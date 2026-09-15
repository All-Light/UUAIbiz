// MCP tool catalogue for the UUAIS Business Hub.
//
// Every handler runs through the service-role Supabase client and therefore
// bypasses RLS — authorisation happens once, at the bearer-token check in
// src/routes/api/mcp.ts. Nothing here may be reached without that token.
//
// Writes are opt-in: tools marked `write: true` are only advertised and only
// callable when MCP_ALLOW_WRITES is set, so a leaked read-only token cannot
// mutate the CRM.
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import type { Database } from "@/integrations/supabase/types";

type Enums = Database["public"]["Enums"];
type TaskUpdate = Database["public"]["Tables"]["tasks"]["Update"];
type EventUpdate = Database["public"]["Tables"]["events"]["Update"];

export type ToolDef = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** Mutating tool — hidden and rejected unless MCP_ALLOW_WRITES is set. */
  write?: boolean;
  handler: (args: Record<string, unknown>) => Promise<unknown>;
};

export const TASK_STATUSES = ["To do", "In progress", "Done"] as const;
export const TASK_PRIORITIES = ["Low", "Medium", "High"] as const;
export const EVENT_STATUSES = [
  "Planned",
  "Confirmed",
  "On hold",
  "Completed",
  "Cancelled",
] as const;
export const EVENT_TYPES = [
  "Lunch lecture",
  "Evening event",
  "Weekend event or longer",
  "Other",
] as const;
export const COMPANY_STATUSES = [
  "Contacted",
  "Negotiating",
  "Booked",
  "Discussing",
  "Declined",
  "On hold",
] as const;
export const COMPANY_INDUSTRIES = [
  "VC",
  "Finance",
  "Quant finance",
  "Consulting",
  "Tech",
  "Legal",
  "Other",
] as const;
export const IDEA_CATEGORIES = ["General", "Company idea", "Event idea"] as const;

// ---------------------------------------------------------------- helpers

class ToolError extends Error {}

function str(v: unknown, field: string): string {
  if (typeof v !== "string" || !v.trim())
    throw new ToolError(`"${field}" must be a non-empty string`);
  return v.trim();
}

function optStr(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

function limitOf(v: unknown, fallback = 50): number {
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.trunc(n), 1), 200);
}

function oneOf<T extends readonly string[]>(
  v: unknown,
  allowed: T,
  field: string,
): T[number] | undefined {
  const s = optStr(v);
  if (!s) return undefined;
  if (!allowed.includes(s)) {
    throw new ToolError(`"${field}" must be one of: ${allowed.join(", ")}`);
  }
  return s as T[number];
}

/** ISO date (YYYY-MM-DD) guard — Postgres will reject anything else anyway,
 *  but failing here produces a message the model can actually act on. */
function isoDate(v: unknown, field: string): string | undefined {
  const s = optStr(v);
  if (!s) return undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s))
    throw new ToolError(`"${field}" must be a date as YYYY-MM-DD`);
  return s;
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function daysFromToday(days: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Quote a value for use inside a PostgREST `.or()` filter string, where
 *  commas, dots and parentheses would otherwise be read as syntax. */
function likeArg(v: string): string {
  return `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

type Profile = { id: string; name: string; email: string };

let profileCache: { at: number; rows: Profile[] } | null = null;

/** The team is a dozen people and every tool needs the id↔name↔email mapping,
 *  so it is worth a short TTL cache rather than a join on every call. */
async function profiles(): Promise<Profile[]> {
  if (profileCache && Date.now() - profileCache.at < 60_000) return profileCache.rows;
  const { data, error } = await supabaseAdmin.from("profiles").select("id, name, email");
  if (error) throw new ToolError(error.message);
  profileCache = { at: Date.now(), rows: data ?? [] };
  return profileCache.rows;
}

/** Accepts a profile id, an email, or a (case-insensitive) name. The model
 *  will usually have a name from conversation, not a UUID. */
async function resolveProfile(ref: string): Promise<Profile> {
  const rows = await profiles();
  const needle = ref.trim().toLowerCase();
  const hit =
    rows.find((p) => p.id === ref) ??
    rows.find((p) => p.email.toLowerCase() === needle) ??
    rows.find((p) => p.name.toLowerCase() === needle) ??
    rows.find((p) => p.name.toLowerCase().startsWith(needle));
  if (!hit) {
    throw new ToolError(
      `No team member matches "${ref}". Call list_team to see valid names and emails.`,
    );
  }
  return hit;
}

async function resolveAssignees(v: unknown): Promise<string[] | undefined> {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v))
    throw new ToolError('"assignees" must be an array of names, emails or ids');
  const out: string[] = [];
  for (const ref of v) out.push((await resolveProfile(String(ref))).id);
  return out;
}

/** Replace assignee UUIDs with names so the model never has to echo a UUID. */
async function withNames<T extends { assignees?: string[] | null }>(rows: T[]): Promise<T[]> {
  const byId = new Map((await profiles()).map((p) => [p.id, p]));
  return rows.map((r) => ({
    ...r,
    assignees: (r.assignees ?? []).map((id) => byId.get(id)?.name ?? id),
  }));
}

async function companyNames(ids: (string | null)[]): Promise<Map<string, string>> {
  const wanted = [...new Set(ids.filter((i): i is string => !!i))];
  if (!wanted.length) return new Map();
  const { data } = await supabaseAdmin.from("companies").select("id, name").in("id", wanted);
  return new Map((data ?? []).map((c) => [c.id, c.name]));
}

// ------------------------------------------------------------------ tools

const listTeam: ToolDef = {
  name: "list_team",
  description:
    "List Business Hub members with their name, email and role. Use this to map a " +
    "person mentioned in chat to a CRM account, and to get the email needed to " +
    "reach them on Mattermost.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  handler: async () => {
    const rows = await profiles();
    const { data: roles } = await supabaseAdmin.from("user_roles").select("user_id, role");
    const roleById = new Map((roles ?? []).map((r) => [r.user_id, r.role]));
    return rows.map((p) => ({
      name: p.name,
      email: p.email,
      role: roleById.get(p.id) ?? "viewer",
    }));
  },
};

const listTasks: ToolDef = {
  name: "list_tasks",
  description:
    "List shared team tasks, newest first. Personal tasks are never returned: " +
    "they belong to one member rather than the team.",
  inputSchema: {
    type: "object",
    properties: {
      status: { type: "string", enum: [...TASK_STATUSES] },
      priority: { type: "string", enum: [...TASK_PRIORITIES] },
      assignee: { type: "string", description: "Team member name, email or id" },
      due_before: { type: "string", description: "YYYY-MM-DD" },
      due_after: { type: "string", description: "YYYY-MM-DD" },
      limit: { type: "integer", default: 50, maximum: 200 },
    },
    additionalProperties: false,
  },
  handler: async (a) => {
    let q = supabaseAdmin
      .from("tasks")
      .select(
        "id, title, description, status, priority, due_date, assignees, related_company_id, related_event_id, created_at",
      );

    const status = oneOf(a.status, TASK_STATUSES, "status");
    if (status) q = q.eq("status", status as Enums["task_status"]);
    const priority = oneOf(a.priority, TASK_PRIORITIES, "priority");
    if (priority) q = q.eq("priority", priority as Enums["task_priority"]);
    // Not optional: personal tasks are private to their owner, and a caller must
    // not be able to opt into reading them by passing a flag.
    q = q.eq("personal", false);

    const assignee = optStr(a.assignee);
    if (assignee) q = q.contains("assignees", [(await resolveProfile(assignee)).id]);

    const before = isoDate(a.due_before, "due_before");
    if (before) q = q.lte("due_date", before);
    const after = isoDate(a.due_after, "due_after");
    if (after) q = q.gte("due_date", after);

    const { data, error } = await q
      .order("created_at", { ascending: false })
      .limit(limitOf(a.limit));
    if (error) throw new ToolError(error.message);

    const companies = await companyNames((data ?? []).map((t) => t.related_company_id));
    const named = await withNames(data ?? []);
    return named.map(({ related_company_id, ...t }) => ({
      ...t,
      company: related_company_id ? (companies.get(related_company_id) ?? null) : null,
    }));
  },
};

const listEvents: ToolDef = {
  name: "list_events",
  description: "List events with date, status, venue, participants and partner company.",
  inputSchema: {
    type: "object",
    properties: {
      status: { type: "string", enum: [...EVENT_STATUSES] },
      event_type: { type: "string", enum: [...EVENT_TYPES] },
      from: { type: "string", description: "YYYY-MM-DD, inclusive" },
      to: { type: "string", description: "YYYY-MM-DD, inclusive" },
      limit: { type: "integer", default: 50, maximum: 200 },
    },
    additionalProperties: false,
  },
  handler: async (a) => {
    let q = supabaseAdmin
      .from("events")
      .select(
        "id, title, event_type, status, date, duration, venue, participant_count, notes, luma_link, assignees, company_id, revenue_from_partner, cost_to_us, food_cost",
      );

    const status = oneOf(a.status, EVENT_STATUSES, "status");
    if (status) q = q.eq("status", status as Enums["event_status"]);
    const type = oneOf(a.event_type, EVENT_TYPES, "event_type");
    if (type) q = q.eq("event_type", type as Enums["event_type"]);
    const from = isoDate(a.from, "from");
    if (from) q = q.gte("date", from);
    const to = isoDate(a.to, "to");
    if (to) q = q.lte("date", to);

    const { data, error } = await q.order("date", { ascending: true }).limit(limitOf(a.limit));
    if (error) throw new ToolError(error.message);

    const companies = await companyNames((data ?? []).map((e) => e.company_id));
    const named = await withNames(data ?? []);
    return named.map(({ company_id, ...e }) => ({
      ...e,
      partner: company_id ? (companies.get(company_id) ?? null) : null,
    }));
  },
};

const listMeetings: ToolDef = {
  name: "list_meetings",
  description: "List meetings (internal and external) with date, time and attendees.",
  inputSchema: {
    type: "object",
    properties: {
      from: { type: "string", description: "YYYY-MM-DD, inclusive" },
      to: { type: "string", description: "YYYY-MM-DD, inclusive" },
      internal: { type: "boolean", description: "true = internal only, false = external only" },
      limit: { type: "integer", default: 50, maximum: 200 },
    },
    additionalProperties: false,
  },
  handler: async (a) => {
    let q = supabaseAdmin
      .from("meetings")
      .select("id, title, meeting_date, meeting_time, internal, notes, assignees, company_id");
    const from = isoDate(a.from, "from");
    if (from) q = q.gte("meeting_date", from);
    const to = isoDate(a.to, "to");
    if (to) q = q.lte("meeting_date", to);
    if (typeof a.internal === "boolean") q = q.eq("internal", a.internal);

    const { data, error } = await q
      .order("meeting_date", { ascending: true })
      .limit(limitOf(a.limit));
    if (error) throw new ToolError(error.message);

    const companies = await companyNames((data ?? []).map((m) => m.company_id));
    const named = await withNames(data ?? []);
    return named.map(({ company_id, ...m }) => ({
      ...m,
      company: company_id ? (companies.get(company_id) ?? null) : null,
    }));
  },
};

const listCompanies: ToolDef = {
  name: "list_companies",
  description:
    "List companies in the outreach pipeline with status, industry, owner and meeting state.",
  inputSchema: {
    type: "object",
    properties: {
      status: { type: "string", enum: [...COMPANY_STATUSES] },
      industry: { type: "string", enum: [...COMPANY_INDUSTRIES] },
      search: { type: "string", description: "Case-insensitive match on company name" },
      established_partner: { type: "boolean" },
      limit: { type: "integer", default: 50, maximum: 200 },
    },
    additionalProperties: false,
  },
  handler: async (a) => {
    let q = supabaseAdmin
      .from("companies")
      .select(
        "id, name, status, industry, established_partner, meeting_booked, meeting_date, last_contact_date, contact_person, contact_email, notes, assignees",
      );
    const status = oneOf(a.status, COMPANY_STATUSES, "status");
    if (status) q = q.eq("status", status as Enums["company_status"]);
    const industry = oneOf(a.industry, COMPANY_INDUSTRIES, "industry");
    if (industry) q = q.eq("industry", industry as Enums["company_industry"]);
    if (typeof a.established_partner === "boolean") {
      q = q.eq("established_partner", a.established_partner);
    }
    const search = optStr(a.search);
    if (search) q = q.ilike("name", `%${search}%`);

    const { data, error } = await q
      .order("updated_at", { ascending: false })
      .limit(limitOf(a.limit));
    if (error) throw new ToolError(error.message);
    return withNames(data ?? []);
  },
};

const listContacts: ToolDef = {
  name: "list_contacts",
  description: "List people attached to companies, with role, email and phone.",
  inputSchema: {
    type: "object",
    properties: {
      search: { type: "string", description: "Case-insensitive match on contact name" },
      company: { type: "string", description: "Company name" },
      limit: { type: "integer", default: 50, maximum: 200 },
    },
    additionalProperties: false,
  },
  handler: async (a) => {
    let q = supabaseAdmin
      .from("contacts")
      .select("id, name, role, email, phone, company_name, notes");
    const search = optStr(a.search);
    if (search) q = q.ilike("name", `%${search}%`);
    const company = optStr(a.company);
    if (company) q = q.ilike("company_name", `%${company}%`);
    const { data, error } = await q.order("name").limit(limitOf(a.limit));
    if (error) throw new ToolError(error.message);
    return data ?? [];
  },
};

const listInfo: ToolDef = {
  name: "list_info",
  description:
    "The Business Hub's internal info pages: how the society works, routines, " +
    "guidelines and reference material written by admins. Read this before " +
    "answering questions about processes or policy.",
  inputSchema: {
    type: "object",
    properties: {
      search: { type: "string", description: "Case-insensitive match on title or body" },
    },
    additionalProperties: false,
  },
  handler: async (a) => {
    let q = supabaseAdmin.from("info_sections").select("id, title, body, updated_at");
    const search = optStr(a.search);
    if (search) {
      const needle = `%${search}%`;
      q = q.or(`title.ilike.${likeArg(needle)},body.ilike.${likeArg(needle)}`);
    }
    const { data, error } = await q
      .order("sort_order", { ascending: true })
      .order("created_at", { ascending: true });
    if (error) throw new ToolError(error.message);
    return data ?? [];
  },
};

const listIdeas: ToolDef = {
  name: "list_ideas",
  description:
    "Posts on the ideas board (general, company ideas, event ideas) with author, " +
    "like count and comments, newest first.",
  inputSchema: {
    type: "object",
    properties: {
      category: { type: "string", enum: [...IDEA_CATEGORIES] },
      search: { type: "string", description: "Case-insensitive match on post content" },
      limit: { type: "integer", default: 20, maximum: 200 },
    },
    additionalProperties: false,
  },
  handler: async (a) => {
    let q = supabaseAdmin
      .from("board_posts")
      .select(
        "id, category, content, author_id, created_at, updated_at, likes:idea_likes(user_id), comments:idea_comments(content, author_id, created_at)",
      );
    const category = oneOf(a.category, IDEA_CATEGORIES, "category");
    if (category) q = q.eq("category", category);
    const search = optStr(a.search);
    if (search) q = q.ilike("content", `%${search}%`);

    const { data, error } = await q
      .order("created_at", { ascending: false })
      .order("created_at", { referencedTable: "idea_comments", ascending: true })
      .limit(limitOf(a.limit, 20));
    if (error) throw new ToolError(error.message);

    const byId = new Map((await profiles()).map((p) => [p.id, p.name]));
    const nameOf = (id: string | null) => (id ? (byId.get(id) ?? "Unknown") : "Unknown");
    return (data ?? []).map(({ author_id, likes, comments, ...post }) => ({
      ...post,
      author: nameOf(author_id),
      likes: likes?.length ?? 0,
      comments: (comments ?? []).map(({ author_id: cid, ...c }) => ({
        ...c,
        author: nameOf(cid),
      })),
    }));
  },
};

const listContracts: ToolDef = {
  name: "list_contracts",
  description:
    "Partnership contracts that have been generated, newest first: company, event " +
    "type, price, language and who generated it. The full contract text is not " +
    "included.",
  inputSchema: {
    type: "object",
    properties: {
      company: { type: "string", description: "Case-insensitive match on company name" },
      event_type: { type: "string", enum: [...EVENT_TYPES] },
      limit: { type: "integer", default: 50, maximum: 200 },
    },
    additionalProperties: false,
  },
  handler: async (a) => {
    let q = supabaseAdmin
      .from("contracts")
      .select(
        "id, company_name, event_type, price, language, custom_terms, date_generated, generated_by",
      );
    const company = optStr(a.company);
    if (company) q = q.ilike("company_name", `%${company}%`);
    const type = oneOf(a.event_type, EVENT_TYPES, "event_type");
    if (type) q = q.eq("event_type", type as Enums["event_type"]);

    const { data, error } = await q
      .order("date_generated", { ascending: false })
      .limit(limitOf(a.limit));
    if (error) throw new ToolError(error.message);

    const byId = new Map((await profiles()).map((p) => [p.id, p.name]));
    return (data ?? []).map(({ generated_by, ...c }) => ({
      ...c,
      generated_by: generated_by ? (byId.get(generated_by) ?? null) : null,
    }));
  },
};

const upcoming: ToolDef = {
  name: "upcoming",
  description:
    "One digest of everything happening in the next N days: events, meetings and " +
    "tasks due, plus tasks already overdue. This is the right first call for " +
    '"what is coming up?" and for building reminders.',
  inputSchema: {
    type: "object",
    properties: {
      days: { type: "integer", default: 14, minimum: 1, maximum: 365 },
      assignee: {
        type: "string",
        description: "Optional: restrict tasks and events to one team member",
      },
    },
    additionalProperties: false,
  },
  handler: async (a) => {
    const days = Math.min(Math.max(Number(a.days) || 14, 1), 365);
    const from = today();
    const to = daysFromToday(days);
    const assignee = optStr(a.assignee);
    const profileId = assignee ? (await resolveProfile(assignee)).id : undefined;

    const tasksQ = supabaseAdmin
      .from("tasks")
      .select("id, title, status, priority, due_date, assignees, personal")
      .eq("personal", false)
      .neq("status", "Done")
      .not("due_date", "is", null)
      .lte("due_date", to)
      .order("due_date", { ascending: true });

    const eventsQ = supabaseAdmin
      .from("events")
      .select("id, title, event_type, status, date, venue, assignees")
      .gte("date", from)
      .lte("date", to)
      .order("date", { ascending: true });

    const meetingsQ = supabaseAdmin
      .from("meetings")
      .select("id, title, meeting_date, meeting_time, internal, assignees")
      .gte("meeting_date", from)
      .lte("meeting_date", to)
      .order("meeting_date", { ascending: true });

    const [t, e, m] = await Promise.all([
      profileId ? tasksQ.contains("assignees", [profileId]) : tasksQ,
      profileId ? eventsQ.contains("assignees", [profileId]) : eventsQ,
      profileId ? meetingsQ.contains("assignees", [profileId]) : meetingsQ,
    ]);
    for (const r of [t, e, m]) if (r.error) throw new ToolError(r.error.message);

    const allTasks = await withNames(t.data ?? []);
    return {
      window: { from, to, days },
      overdue_tasks: allTasks.filter((x) => x.due_date && x.due_date < from),
      tasks_due: allTasks.filter((x) => x.due_date && x.due_date >= from),
      events: await withNames(e.data ?? []),
      meetings: await withNames(m.data ?? []),
    };
  },
};

const search: ToolDef = {
  name: "search",
  description:
    "Free-text search across companies, contacts, events, tasks, info pages and " +
    "ideas at once. Use when you do not know which module holds the answer.",
  inputSchema: {
    type: "object",
    properties: {
      q: { type: "string", description: "Search text" },
      limit: { type: "integer", default: 10, maximum: 50 },
    },
    required: ["q"],
    additionalProperties: false,
  },
  handler: async (a) => {
    const needle = `%${str(a.q, "q")}%`;
    const n = limitOf(a.limit, 10);
    const [companies, contacts, events, tasks, info, ideas] = await Promise.all([
      supabaseAdmin
        .from("companies")
        .select("id, name, status, industry")
        .ilike("name", needle)
        .limit(n),
      supabaseAdmin
        .from("contacts")
        .select("id, name, role, company_name")
        .ilike("name", needle)
        .limit(n),
      supabaseAdmin
        .from("events")
        .select("id, title, status, date")
        .ilike("title", needle)
        .limit(n),
      supabaseAdmin
        .from("tasks")
        .select("id, title, status, due_date")
        .eq("personal", false)
        .ilike("title", needle)
        .limit(n),
      supabaseAdmin
        .from("info_sections")
        .select("id, title")
        .or(`title.ilike.${likeArg(needle)},body.ilike.${likeArg(needle)}`)
        .limit(n),
      supabaseAdmin
        .from("board_posts")
        .select("id, category, content, created_at")
        .ilike("content", needle)
        .limit(n),
    ]);
    return {
      companies: companies.data ?? [],
      contacts: contacts.data ?? [],
      events: events.data ?? [],
      tasks: tasks.data ?? [],
      info_pages: info.data ?? [],
      ideas: ideas.data ?? [],
    };
  },
};

// ------------------------------------------------------------ write tools

const createTask: ToolDef = {
  name: "create_task",
  description:
    "Create a shared team task. Always confirm the title, assignees and due date " +
    "with the requester before calling this.",
  write: true,
  inputSchema: {
    type: "object",
    properties: {
      title: { type: "string" },
      description: { type: "string" },
      status: { type: "string", enum: [...TASK_STATUSES], default: "To do" },
      priority: { type: "string", enum: [...TASK_PRIORITIES], default: "Medium" },
      due_date: { type: "string", description: "YYYY-MM-DD" },
      assignees: {
        type: "array",
        items: { type: "string" },
        description: "Team member names, emails or ids",
      },
    },
    required: ["title"],
    additionalProperties: false,
  },
  handler: async (a) => {
    const { data, error } = await supabaseAdmin
      .from("tasks")
      .insert({
        title: str(a.title, "title"),
        description: optStr(a.description) ?? null,
        status: (oneOf(a.status, TASK_STATUSES, "status") ?? "To do") as Enums["task_status"],
        priority: (oneOf(a.priority, TASK_PRIORITIES, "priority") ??
          "Medium") as Enums["task_priority"],
        due_date: isoDate(a.due_date, "due_date") ?? null,
        assignees: (await resolveAssignees(a.assignees)) ?? [],
        personal: false,
      })
      .select("id, title, status, priority, due_date")
      .single();
    if (error) throw new ToolError(error.message);
    return { created: data };
  },
};

const updateTask: ToolDef = {
  name: "update_task",
  description:
    "Update an existing shared task. Pass only the fields you intend to change; " +
    "get the id from list_tasks or search first.",
  write: true,
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Task id from list_tasks" },
      title: { type: "string" },
      description: { type: "string" },
      status: { type: "string", enum: [...TASK_STATUSES] },
      priority: { type: "string", enum: [...TASK_PRIORITIES] },
      due_date: { type: "string", description: "YYYY-MM-DD" },
      assignees: { type: "array", items: { type: "string" } },
    },
    required: ["id"],
    additionalProperties: false,
  },
  handler: async (a) => {
    const patch: TaskUpdate = {};
    if (a.title !== undefined) patch.title = str(a.title, "title");
    if (a.description !== undefined) patch.description = optStr(a.description) ?? null;
    if (a.status !== undefined) patch.status = oneOf(a.status, TASK_STATUSES, "status");
    if (a.priority !== undefined) patch.priority = oneOf(a.priority, TASK_PRIORITIES, "priority");
    if (a.due_date !== undefined) patch.due_date = isoDate(a.due_date, "due_date") ?? null;
    if (a.assignees !== undefined) patch.assignees = await resolveAssignees(a.assignees);
    for (const k of Object.keys(patch)) {
      if (patch[k as keyof typeof patch] === undefined) delete patch[k as keyof typeof patch];
    }
    if (!Object.keys(patch).length)
      throw new ToolError("Nothing to update — pass at least one field");

    const { data, error } = await supabaseAdmin
      .from("tasks")
      .update(patch)
      .eq("id", str(a.id, "id"))
      .eq("personal", false)
      .select("id, title, status, priority, due_date")
      .single();
    if (error) throw new ToolError(error.message);
    if (!data) throw new ToolError("No shared task with that id");
    return { updated: data };
  },
};

const createEvent: ToolDef = {
  name: "create_event",
  description: "Create an event. Confirm title, type and date with the requester first.",
  write: true,
  inputSchema: {
    type: "object",
    properties: {
      title: { type: "string" },
      event_type: { type: "string", enum: [...EVENT_TYPES], default: "Other" },
      status: { type: "string", enum: [...EVENT_STATUSES], default: "Planned" },
      date: { type: "string", description: "YYYY-MM-DD" },
      venue: { type: "string" },
      notes: { type: "string" },
      participant_count: { type: "integer" },
      assignees: { type: "array", items: { type: "string" } },
    },
    required: ["title"],
    additionalProperties: false,
  },
  handler: async (a) => {
    const count = a.participant_count === undefined ? null : Number(a.participant_count);
    const { data, error } = await supabaseAdmin
      .from("events")
      .insert({
        title: str(a.title, "title"),
        event_type: (oneOf(a.event_type, EVENT_TYPES, "event_type") ??
          "Other") as Enums["event_type"],
        status: (oneOf(a.status, EVENT_STATUSES, "status") ?? "Planned") as Enums["event_status"],
        date: isoDate(a.date, "date") ?? null,
        venue: optStr(a.venue) ?? null,
        notes: optStr(a.notes) ?? null,
        participant_count: Number.isFinite(count) ? count : null,
        assignees: (await resolveAssignees(a.assignees)) ?? [],
      })
      .select("id, title, event_type, status, date, venue")
      .single();
    if (error) throw new ToolError(error.message);
    return { created: data };
  },
};

const updateEvent: ToolDef = {
  name: "update_event",
  description:
    "Update an existing event. Pass only the fields you intend to change; get the " +
    "id from list_events or search first.",
  write: true,
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Event id from list_events" },
      title: { type: "string" },
      event_type: { type: "string", enum: [...EVENT_TYPES] },
      status: { type: "string", enum: [...EVENT_STATUSES] },
      date: { type: "string", description: "YYYY-MM-DD" },
      venue: { type: "string" },
      notes: { type: "string" },
      participant_count: { type: "integer" },
      assignees: { type: "array", items: { type: "string" } },
    },
    required: ["id"],
    additionalProperties: false,
  },
  handler: async (a) => {
    const patch: EventUpdate = {};
    if (a.title !== undefined) patch.title = str(a.title, "title");
    if (a.event_type !== undefined)
      patch.event_type = oneOf(a.event_type, EVENT_TYPES, "event_type");
    if (a.status !== undefined) patch.status = oneOf(a.status, EVENT_STATUSES, "status");
    if (a.date !== undefined) patch.date = isoDate(a.date, "date") ?? null;
    if (a.venue !== undefined) patch.venue = optStr(a.venue) ?? null;
    if (a.notes !== undefined) patch.notes = optStr(a.notes) ?? null;
    if (a.participant_count !== undefined) {
      const n = Number(a.participant_count);
      patch.participant_count = Number.isFinite(n) ? n : null;
    }
    if (a.assignees !== undefined) patch.assignees = await resolveAssignees(a.assignees);
    for (const k of Object.keys(patch)) {
      if (patch[k as keyof typeof patch] === undefined) delete patch[k as keyof typeof patch];
    }
    if (!Object.keys(patch).length)
      throw new ToolError("Nothing to update — pass at least one field");

    const { data, error } = await supabaseAdmin
      .from("events")
      .update(patch)
      .eq("id", str(a.id, "id"))
      .select("id, title, event_type, status, date, venue")
      .single();
    if (error) throw new ToolError(error.message);
    if (!data) throw new ToolError("No event with that id");
    return { updated: data };
  },
};

export const ALL_TOOLS: ToolDef[] = [
  listTeam,
  listTasks,
  listEvents,
  listMeetings,
  listCompanies,
  listContacts,
  listInfo,
  listIdeas,
  listContracts,
  upcoming,
  search,
  createTask,
  updateTask,
  createEvent,
  updateEvent,
];

export function writesEnabled(): boolean {
  return process.env.MCP_ALLOW_WRITES === "true";
}

/** Tools this deployment is willing to advertise. */
export function visibleTools(): ToolDef[] {
  return writesEnabled() ? ALL_TOOLS : ALL_TOOLS.filter((t) => !t.write);
}

export { ToolError };
