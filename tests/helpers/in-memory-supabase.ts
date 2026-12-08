import type {
  DataClient,
  DataQueryBuilder,
  DataResponse,
} from "@/lib/data/repository";

/**
 * In-memory Supabase/PostgREST stub for data-layer integration tests.
 *
 * This is NOT a database. It is a faithful model of the exact surface the
 * repository uses (from/select/insert/update/eq/in/order/limit/single)
 * with the RLS rules of rls-starter.sql + the readiness migration +
 * the data-layer migration re-implemented as row filters/checks:
 * denied inserts/updates return PostgREST's 42501 shape; denied selects
 * silently filter rows, exactly as Postgres RLS does. The SQL policies
 * themselves are verified separately against real Postgres (PGlite) in
 * tests/rls-pglite.test.ts — this stub exists because supabase-js speaks
 * PostgREST HTTP, which no local Postgres provides.
 *
 * Verification level, stated plainly: repository logic + state-machine
 * enforcement are proven end-to-end here; SQL policy text is proven in
 * the PGlite suite; the two are kept in sync by hand, and the deploy
 * package keeps the disposable-live-project RLS pass as a staging step.
 */

type Row = Record<string, unknown>;

export type StubProfile = {
  user_id: string;
  display_name: string;
  handle: string | null;
  is_adult_verified: boolean;
  is_moderator: boolean;
};

const LOCKED_OR_LATER = ["record_lock", "deliberating", "verdict_ready", "closed"];
const RLS_ERROR = {
  code: "42501",
  message: "new row violates row-level security policy",
};

export function createInMemorySupabase(seed: { profiles: StubProfile[] }) {
  let clock = 0;
  const now = () => new Date(Date.UTC(2026, 11, 8, 12, 0, clock++)).toISOString();
  let actionSeq = 0;

  const tables: Record<string, Row[]> = {
    profiles: seed.profiles.map((p) => ({ ...p, avatar_url: null, created_at: now() })),
    cases: [],
    case_parties: [],
    statements: [],
    exhibits: [],
    votes: [],
    moderation_actions: [],
    consent_records: [],
  };

  const profileOf = (uid: string | null) =>
    tables.profiles.find((p) => p.user_id === uid) ?? null;
  const isModerator = (uid: string | null) => Boolean(profileOf(uid)?.is_moderator);
  const isAdult = (uid: string | null) => Boolean(profileOf(uid)?.is_adult_verified);
  const caseOf = (id: unknown) => tables.cases.find((c) => c.id === id) ?? null;
  const isParty = (caseId: unknown, uid: string | null) =>
    tables.case_parties.some((p) => p.case_id === caseId && p.user_id === uid);
  const partyById = (id: unknown) => tables.case_parties.find((p) => p.id === id) ?? null;

  // ---------------------------------------------------------- RLS model
  function canSelect(table: string, row: Row, uid: string | null): boolean {
    switch (table) {
      case "profiles":
        return row.user_id === uid || isModerator(uid);
      case "cases":
        return row.filer_user_id === uid || isModerator(uid);
      case "case_parties":
        return (
          isModerator(uid) || row.user_id === uid || caseOf(row.case_id)?.filer_user_id === uid
        );
      case "statements":
      case "exhibits": {
        if (isModerator(uid)) return true;
        if (caseOf(row.case_id)?.filer_user_id === uid) return true;
        if (isParty(row.case_id, uid)) return true;
        const c = caseOf(row.case_id);
        return Boolean(
          uid &&
            row.moderation_state === "approved" &&
            c &&
            LOCKED_OR_LATER.includes(c.status as string),
        );
      }
      case "moderation_actions":
        return isModerator(uid);
      case "consent_records":
        return row.user_id === uid || isModerator(uid);
      case "votes":
        return row.juror_user_id === uid || isModerator(uid);
      default:
        return false;
    }
  }

  function canInsert(table: string, row: Row, uid: string | null): boolean {
    switch (table) {
      case "cases":
        return row.filer_user_id === uid && isAdult(uid);
      case "case_parties": {
        const c = caseOf(row.case_id);
        if (!c) return false;
        if (c.filer_user_id === uid)
          return ["draft", "changes_requested", "bench_review"].includes(c.status as string);
        if (isModerator(uid))
          return ["draft", "changes_requested", "bench_review", "respondent_pending"].includes(
            c.status as string,
          );
        return false;
      }
      case "statements": {
        const party = partyById(row.party_id);
        const c = caseOf(row.case_id);
        return Boolean(
          party &&
            party.user_id === uid &&
            c &&
            ["draft", "changes_requested", "bench_review"].includes(c.status as string),
        );
      }
      case "exhibits": {
        const c = caseOf(row.case_id);
        if (!c) return false;
        const partyOk =
          row.party_id == null || partyById(row.party_id)?.user_id === uid;
        const member = c.filer_user_id === uid || isParty(row.case_id, uid);
        return Boolean(
          partyOk &&
            member &&
            ["draft", "changes_requested", "bench_review", "respondent_pending"].includes(
              c.status as string,
            ),
        );
      }
      case "moderation_actions":
        return isModerator(uid);
      case "consent_records":
        return row.user_id === uid;
      case "votes": {
        const c = caseOf(row.case_id);
        return Boolean(
          row.juror_user_id === uid &&
            isAdult(uid) &&
            c &&
            c.status === "deliberating" &&
            c.filer_user_id !== uid &&
            !isParty(row.case_id, uid),
        );
      }
      default:
        return false;
    }
  }

  function canUpdate(table: string, row: Row, uid: string | null): boolean {
    switch (table) {
      case "cases":
        if (isModerator(uid)) return true;
        return (
          row.filer_user_id === uid &&
          ["draft", "changes_requested"].includes(row.status as string)
        );
      case "case_parties":
        return row.user_id === uid || isModerator(uid);
      case "statements": {
        if (isModerator(uid)) return true;
        const party = partyById(row.party_id);
        const c = caseOf(row.case_id);
        return Boolean(
          party &&
            party.user_id === uid &&
            row.is_locked === false &&
            c &&
            ["draft", "changes_requested"].includes(c.status as string),
        );
      }
      case "exhibits":
        return isModerator(uid);
      default:
        return false;
    }
  }

  // Unique constraints from schema-recovered.sql, enforced like Postgres
  // (a violation aborts the insert with SQLSTATE 23505).
  const UNIQUE_KEYS: Record<string, string[][]> = {
    profiles: [["user_id"]],
    case_parties: [["case_id", "role"]],
    statements: [["party_id", "version"]],
    votes: [["case_id", "juror_user_id"]],
  };

  function violatesUnique(table: string, candidate: Row, pending: Row[]): boolean {
    const keySets = UNIQUE_KEYS[table] ?? [];
    return keySets.some((keys) =>
      [...tables[table], ...pending].some((existing) =>
        keys.every((k) => existing[k] === candidate[k]),
      ),
    );
  }

  function applyDefaults(table: string, row: Row): Row {
    const out = { ...row };
    if (out.id === undefined && table !== "moderation_actions") {
      out.id = crypto.randomUUID();
    }
    if (table === "moderation_actions") out.id = ++actionSeq;
    if (out.created_at === undefined) out.created_at = now();
    switch (table) {
      case "cases":
        out.status ??= "draft";
        out.requested_outcome ??= null;
        out.public_slug ??= null;
        out.respondent_consent_required ??= true;
        out.voting_opens_at ??= null;
        out.voting_closes_at ??= null;
        out.published_at ??= null;
        out.closed_at ??= null;
        break;
      case "case_parties":
        out.user_id ??= null;
        out.consented_to_publication ??= false;
        out.consented_at ??= null;
        break;
      case "statements":
        out.version ??= 1;
        out.is_locked ??= false;
        out.moderation_state ??= "pending";
        break;
      case "exhibits":
        out.party_id ??= null;
        out.storage_path ??= null;
        out.mime_type ??= null;
        out.sha256 ??= null;
        out.moderation_state ??= "pending";
        break;
      case "votes":
        out.reason_code ??= null;
        out.both_sides_viewed ??= false;
        out.required_exhibits_viewed ??= false;
        out.comprehension_passed ??= false;
        // The generated column, mirrored.
        out.qualified = Boolean(
          out.both_sides_viewed && out.required_exhibits_viewed && out.comprehension_passed,
        );
        break;
      case "moderation_actions":
        out.case_id ??= null;
        out.target_id ??= null;
        out.metadata ??= {};
        break;
      case "consent_records":
        out.accepted_at ??= now();
        out.revoked_at ??= null;
        break;
    }
    return out;
  }

  function viewRows(view: string): Row[] {
    if (view === "public_cases") {
      return tables.cases
        .filter((c) => LOCKED_OR_LATER.includes(c.status as string))
        .map((c) => ({
          id: c.id,
          mode: c.mode,
          status: c.status,
          title: c.title,
          jury_question: c.jury_question,
          category: c.category,
          public_slug: c.public_slug,
          published_at: c.published_at,
        }));
    }
    if (view === "case_vote_tally") {
      const grouped = new Map<string, Row>();
      for (const v of tables.votes) {
        const key = `${v.case_id}|${v.selected_party}`;
        const g =
          grouped.get(key) ??
          { case_id: v.case_id, selected_party: v.selected_party, total_votes: 0, qualified_votes: 0 };
        g.total_votes = (g.total_votes as number) + 1;
        if (v.qualified) g.qualified_votes = (g.qualified_votes as number) + 1;
        grouped.set(key, g);
      }
      return [...grouped.values()];
    }
    return [];
  }

  // ------------------------------------------------------- query builder
  type Filter = { column: string; op: "eq" | "in"; value: unknown };

  class Builder implements DataQueryBuilder {
    private op: "select" | "insert" | "update" | null = null;
    private payload: Row | Row[] | null = null;
    private filters: Filter[] = [];
    private orderSpec: { column: string; ascending: boolean } | null = null;
    private limitN: number | null = null;
    private columns: string | null = null;
    private returning = false;

    constructor(
      private table: string,
      private uid: string | null,
    ) {}

    select(columns = "*"): DataQueryBuilder {
      if (this.op === null) {
        this.op = "select";
        this.columns = columns;
      } else {
        this.returning = true;
        this.columns = columns;
      }
      return this;
    }
    insert(row: Row | Row[]): DataQueryBuilder {
      this.op = "insert";
      this.payload = row;
      return this;
    }
    update(patch: Row): DataQueryBuilder {
      this.op = "update";
      this.payload = patch;
      return this;
    }
    eq(column: string, value: unknown): DataQueryBuilder {
      this.filters.push({ column, op: "eq", value });
      return this;
    }
    in(column: string, values: readonly unknown[]): DataQueryBuilder {
      this.filters.push({ column, op: "in", value: [...values] });
      return this;
    }
    order(column: string, options?: { ascending?: boolean }): DataQueryBuilder {
      this.orderSpec = { column, ascending: options?.ascending !== false };
      return this;
    }
    limit(count: number): DataQueryBuilder {
      this.limitN = count;
      return this;
    }

    private matches(row: Row): boolean {
      return this.filters.every((f) =>
        f.op === "eq"
          ? row[f.column] === f.value
          : (f.value as unknown[]).includes(row[f.column]),
      );
    }

    private project(row: Row): Row {
      if (!this.columns || this.columns === "*") return { ...row };
      const cols = this.columns.split(",").map((c) => c.trim());
      const out: Row = {};
      for (const c of cols) out[c] = row[c];
      return out;
    }

    private sourceRows(): Row[] {
      if (this.table === "public_cases" || this.table === "case_vote_tally") {
        return viewRows(this.table);
      }
      return tables[this.table] ?? [];
    }

    private execute(): DataResponse {
      try {
        if (this.op === "insert") {
          const rows = (Array.isArray(this.payload) ? this.payload : [this.payload!]).map(
            (r) => applyDefaults(this.table, r as Row),
          );
          for (const r of rows) {
            if (!canInsert(this.table, r, this.uid)) {
              return { data: null, error: { ...RLS_ERROR } };
            }
          }
          const accepted: Row[] = [];
          for (const r of rows) {
            if (violatesUnique(this.table, r, accepted)) {
              return {
                data: null,
                error: {
                  code: "23505",
                  message: `duplicate key value violates unique constraint on ${this.table}`,
                },
              };
            }
            accepted.push(r);
          }
          tables[this.table].push(...rows);
          return {
            data: this.returning ? rows.map((r) => this.project(r)) : null,
            error: null,
          };
        }
        if (this.op === "update") {
          const patch = this.payload as Row;
          const updated: Row[] = [];
          for (const row of tables[this.table]) {
            if (!this.matches(row)) continue;
            if (!canUpdate(this.table, row, this.uid)) continue; // RLS: silently skips
            Object.assign(row, patch);
            updated.push(row);
          }
          return {
            data: this.returning ? updated.map((r) => this.project(r)) : null,
            error: null,
          };
        }
        // select (default)
        let rows = this.sourceRows().filter(
          (r) =>
            (this.table === "public_cases" || this.table === "case_vote_tally"
              ? true
              : canSelect(this.table, r, this.uid)) && this.matches(r),
        );
        if (this.orderSpec) {
          const { column, ascending } = this.orderSpec;
          rows = [...rows].sort((a, b) => {
            const av = String(a[column] ?? "");
            const bv = String(b[column] ?? "");
            return ascending ? av.localeCompare(bv) : bv.localeCompare(av);
          });
        }
        if (this.limitN !== null) rows = rows.slice(0, this.limitN);
        return { data: rows.map((r) => this.project(r)), error: null };
      } catch (e) {
        return { data: null, error: { message: e instanceof Error ? e.message : String(e) } };
      }
    }

    async single(): Promise<DataResponse> {
      const res = this.execute();
      if (res.error) return res;
      const rows = (res.data as Row[] | null) ?? [];
      if (rows.length !== 1) {
        return {
          data: null,
          error: {
            code: "PGRST116",
            message: "JSON object requested, multiple (or no) rows returned",
          },
        };
      }
      return { data: rows[0], error: null };
    }

    async maybeSingle(): Promise<DataResponse> {
      const res = this.execute();
      if (res.error) return res;
      const rows = (res.data as Row[] | null) ?? [];
      if (rows.length === 0) return { data: null, error: null };
      if (rows.length > 1) {
        return {
          data: null,
          error: { code: "PGRST116", message: "JSON object requested, multiple rows returned" },
        };
      }
      return { data: rows[0], error: null };
    }

    then<TResult1 = DataResponse, TResult2 = never>(
      onfulfilled?: ((value: DataResponse) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
    ): Promise<TResult1 | TResult2> {
      return Promise.resolve(this.execute()).then(onfulfilled, onrejected);
    }
  }

  return {
    tables,
    /** A repository-facing client bound to one session user (null = anon). */
    clientFor(uid: string | null): DataClient {
      return {
        from: (table: string) => new Builder(table, uid) as DataQueryBuilder,
      };
    },
  };
}

export type InMemorySupabase = ReturnType<typeof createInMemorySupabase>;
