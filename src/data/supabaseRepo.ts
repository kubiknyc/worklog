/**
 * Supabase implementation of Repository (online path — used by the web build and
 * as the native fallback when the device database can't open).
 *
 * Role/company scoping is enforced server-side by RLS: reads simply return fewer
 * rows for a sub than a super. Writes go through the SECURITY DEFINER RPCs
 * (create_report / update_section) which re-check authorization internally — the
 * client never holds direct INSERT/UPDATE on report tables.
 */
import { uuidv4 } from '../lib/uuid';
import { base64ToByteaHex, sectionWirePayload } from '../sync/rpcMap';
import type { Mutation } from '../sync/types';
import { supabase } from '../supabase/client';
import { listHeldWrites, sendLatest, sendsSettled } from './onlineOutbox';
import { fillWeather } from './weatherFill';
import type {
  DailyReportRow,
  Json,
  MemberRow,
  ProjectRow,
  ReportSectionRow,
  Repository,
  SectionKind,
  SubmitReportInput,
  WeatherRow,
} from './types';

/**
 * The screens surface `err.message` verbatim, so the copy has to match what
 * the user actually attempted: a failed submit told to "try loading again"
 * names the wrong operation. Reads keep the default; writes pass
 * WRITE_FAILED.
 */
const WRITE_FAILED = 'Unable to save your changes. Please try again.';

function fail(
  context: string,
  error: { readonly message: string },
  userMessage = 'Unable to load data. Please try again.',
): never {
  // Raw PostgREST messages can leak schema detail — keep them out of the UI,
  // but log them so production failures stay diagnosable.
  console.warn(`[supabaseRepo] ${context} failed:`, error);
  throw new Error(userMessage);
}

const PROJECT_COLUMNS = 'id, name, address, timezone, lat, lng';

// report_amendments(count) is PostgREST's embedded aggregate (RLS-scoped: subs get 0).
const REPORT_COLUMNS = 'id, project_id, report_date, status, report_amendments(count)';

function toReportRow(raw: {
  id: string;
  project_id: string;
  report_date: string;
  status: DailyReportRow['status'];
  report_amendments?: readonly { count: number }[] | null;
}): DailyReportRow {
  return {
    id: raw.id,
    project_id: raw.project_id,
    report_date: raw.report_date,
    status: raw.status,
    amendment_count: raw.report_amendments?.[0]?.count ?? 0,
  };
}

class SupabaseRepository implements Repository {
  async listProjects(): Promise<readonly ProjectRow[]> {
    const { data, error } = await supabase
      .from('projects')
      .select(PROJECT_COLUMNS)
      .order('name', { ascending: true });
    if (error) fail('listProjects', error);
    return (data ?? []) as ProjectRow[];
  }

  async getReportByDate(projectId: string, reportDate: string): Promise<DailyReportRow | null> {
    const { data, error } = await supabase
      .from('daily_reports')
      .select(REPORT_COLUMNS)
      .eq('project_id', projectId)
      .eq('report_date', reportDate)
      .maybeSingle();
    if (error) fail('getReportByDate', error);
    return data ? toReportRow(data) : null;
  }

  async getProject(projectId: string): Promise<ProjectRow | null> {
    const { data, error } = await supabase
      .from('projects')
      .select(PROJECT_COLUMNS)
      .eq('id', projectId)
      .maybeSingle();
    if (error) fail('getProject', error);
    return data as ProjectRow | null;
  }

  async getReport(reportId: string): Promise<DailyReportRow | null> {
    const { data, error } = await supabase
      .from('daily_reports')
      .select(REPORT_COLUMNS)
      .eq('id', reportId)
      .maybeSingle();
    if (error) fail('getReport', error);
    return data ? toReportRow(data) : null;
  }

  async listSections(reportId: string): Promise<readonly ReportSectionRow[]> {
    // Read-your-writes: a reload right after a sheet's Done-flush must see it (MULT-62).
    await sendsSettled(reportId);
    const { data, error } = await supabase
      .from('report_sections')
      .select('report_id, section, payload, is_complete, updated_at')
      .eq('report_id', reportId)
      .order('section', { ascending: true });
    if (error) fail('listSections', error);
    return (data ?? []) as unknown as ReportSectionRow[];
  }

  async listReports(projectId: string): Promise<readonly DailyReportRow[]> {
    const { data, error } = await supabase
      .from('daily_reports')
      .select(REPORT_COLUMNS)
      .eq('project_id', projectId)
      .order('report_date', { ascending: false });
    if (error) fail('listReports', error);
    return (data ?? []).map(toReportRow);
  }

  async getWeather(reportId: string): Promise<WeatherRow | null> {
    await sendsSettled(reportId); // read-your-writes, see listSections
    const { data, error } = await supabase
      .from('report_weather')
      .select(
        'report_id, weather_source, auto_condition, auto_temp_f, override_condition, override_temp_f',
      )
      .eq('report_id', reportId)
      .maybeSingle();
    if (error) fail('getWeather', error);
    return data as WeatherRow | null;
  }

  async listMutations(): Promise<readonly Mutation[]> {
    // Online-only — no local queue. The only queued work is the outbox's
    // network-held and server-refused section writes (MULT-56).
    return listHeldWrites();
  }

  async listMembers(projectId: string): Promise<readonly MemberRow[]> {
    // Identity + role via the project_members → profiles FK embed; the optional
    // PM/super display title is a second RLS-scoped read (report_member_prefs
    // has no FK to project_members to embed across), merged by user_id.
    const { data, error } = await supabase
      .from('project_members')
      .select('user_id, role, profiles!inner(full_name, email)')
      .eq('project_id', projectId);
    if (error) fail('listMembers', error);

    const { data: prefs, error: prefsError } = await supabase
      .from('report_member_prefs')
      .select('user_id, title')
      .eq('project_id', projectId);
    if (prefsError) fail('listMembers(prefs)', prefsError);

    const titleByUser = new Map<string, string | null>(
      (prefs ?? []).map((p) => [p.user_id, p.title]),
    );

    type MemberJoin = {
      user_id: string;
      role: 'super' | 'sub';
      profiles: { full_name: string; email: string | null } | null;
    };
    const members = ((data ?? []) as unknown as MemberJoin[]).map<MemberRow>((m) => ({
      user_id: m.user_id,
      full_name: m.profiles?.full_name ?? '',
      email: m.profiles?.email ?? null,
      role: m.role,
      title: titleByUser.get(m.user_id) ?? null,
    }));
    members.sort((a, b) => a.full_name.localeCompare(b.full_name));
    return members;
  }

  async createReport(projectId: string, reportDate: string): Promise<DailyReportRow> {
    // Get-or-create is server-side and idempotent on p_client_id: the RPC returns
    // this id on success, or the winner's id on a same-day natural-key collision.
    const { data, error } = await supabase.rpc('create_report', {
      p_project_id: projectId,
      p_report_date: reportDate,
      p_client_id: uuidv4(),
    });
    if (error) fail('createReport', error, WRITE_FAILED);
    const reportId = data?.[0]?.report_id;
    if (!reportId)
      fail('createReport', { message: 'create_report returned no report id' }, WRITE_FAILED);
    const report = await this.getReport(reportId);
    if (!report) fail('createReport', { message: 'created report not found' }, WRITE_FAILED);
    // "After create_report while online" (M9) — the web build is online-only,
    // and reaching this line already proves the RPC round-trip above
    // succeeded, so no separate online check is needed here.
    void fillWeather(projectId, reportDate);
    return report;
  }

  async updateSection(
    reportId: string,
    section: SectionKind,
    content: Json,
    isComplete: boolean,
  ): Promise<void> {
    const args = {
      p_report_id: reportId,
      p_section: section,
      // The generated RPC arg type uses supabase-js's own `Json` (mutable
      // arrays); our seam's `Json` is structurally the same but readonly, so a
      // cast bridges the two nominal Json types without loosening the seam.
      // sectionWirePayload (src/sync/rpcMap.ts) is the shared weather wire
      // translation — condition/temp_f snake_case — also used by the native
      // push handler, so the two paths can't drift on the rename.
      p_payload: sectionWirePayload(section, content) as never,
      p_is_complete: isComplete,
    };
    // A network failure (offline) is held by the outbox and resent later —
    // it resolves null here. Only a server refusal comes back as an error.
    // The ORIGINAL content rides along so a held/parked write can be listed
    // on the sync queue screen and re-seed a reopened section sheet.
    const error = await sendLatest({
      reportId,
      section,
      content,
      isComplete,
      send: () => supabase.rpc('update_section', args),
    });
    if (error) fail('updateSection', error, WRITE_FAILED);
  }

  async setActiveProject(): Promise<void> {
    // Online-only build: no local pull cursor to bias, so nothing to record.
  }

  async submitReport(reportId: string, input: SubmitReportInput): Promise<void> {
    const { error } = await supabase.rpc('submit_report', {
      p_report_id: reportId,
      // The generated RPC arg type has p_signer_title as non-nullable
      // `string`; our seam allows null (no title on file) — same narrow cast
      // style as updateSection's p_payload, never loosening the seam type.
      p_signer_title: input.signerTitle as never,
      // Same bytea wire encoding as the native push handler (rpcMap.ts).
      p_signature_png: base64ToByteaHex(input.signaturePngBase64),
    });
    if (error) fail('submitReport', error, WRITE_FAILED);
  }

  async lockReport(reportId: string): Promise<void> {
    const { error } = await supabase.rpc('lock_report', { p_report_id: reportId });
    if (error) fail('lockReport', error, WRITE_FAILED);
  }
}

export const supabaseRepository: Repository = new SupabaseRepository();
