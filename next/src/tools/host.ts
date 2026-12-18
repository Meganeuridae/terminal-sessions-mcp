import * as os from 'node:os';
import * as path from 'node:path';
import { validate, ValidationError } from '../api/validate.js';
import { clause, TermError } from '../core/errors.js';
import { inputBytes, PASTE_END } from '../core/keys.js';
import { compileUserRegex, headOnlyText, testBounded } from '../core/regex.js';
import type { Closed, Command, Front, Lines, Match, OpenSession, Session, SessionEvent, Took } from '../session/types.js';
import { boundedStrings, dirText, duration, endingText, exitText, fitted, fittedLength, frontText, linesText, outputValue, quoted, quotedString, RESULT_MAX_CHARS, SCREEN_ROOM_CHARS, screenChars, screenText, statusLine } from './render.js';
import { SESSION_NAME_RE, TOOLS, WAIT_DEFAULT_S, WAIT_MAX_S, type ToolDef } from './table.js';

const mono = (): number => performance.now();
/**
 * How long a daemon's stop may take to close every session: the shortest stop timeout of what stops it. The shipped
 * termd.service and com.animalabs.termd.plist each give 20 s before SIGKILL; `tsm daemon stop` waits 25 s, and the
 * transient unit the relay starts gets systemd's default, 90 s on Ubuntu 26.04. Their timers start when they send the
 * stop signal, and this budget starts once the daemon handles it, so a KILL can land at its end, before a close's last
 * steps and its log line.
 */
const STOP_BUDGET_MS = 20_000;

export interface Caller {
  scope: string;
  takes: boolean;
  pushes: boolean;
}

export interface ToolResult {
  text: string;
  structured: Record<string, unknown>;
  isError?: true;
}

export interface Wake {
  scope: string;
  session: string;
  tag: 'terminal:ended' | 'terminal:waiting' | 'terminal:exited' | 'terminal:match';
  key: string;
  text: string;
}

export type WakeSink = (w: Wake) => Promise<boolean>;

export interface HostOptions {
  openSession: OpenSession;
  shell: string;
  env: Record<string, string>;
  sessionsDir: string;
  startedAt: number;
  oomScoreAdj?: number;
  now?: () => number;
  log?: (line: string) => void;
}

interface Unseen {
  seq: number;
  at: number;
  wake: Wake;
  lines: string[];
  command: number | undefined;
}

interface Subscriber {
  sink: WakeSink;
  offered: WeakSet<Unseen>;
  busy: boolean;
  gone: boolean;
}

interface Entry {
  scope: string;
  name: string;
  session: Session;
  cursor: number;
  unseen: Map<string, Unseen>;
  watches: Map<number, { key: string; command: number | undefined }>;
  dying: number | undefined;
  closing: boolean;
  closeFailed: string | undefined;
  settling: Set<Promise<void>>;
  latest: Map<string, { at: number; command: number | undefined }>;
  off: () => void;
  takerUsed: boolean;
  exited: boolean;
  finished: boolean;
  left: Unseen[];
}

interface Held {
  took: Took;
  shows: 'all' | 'none' | readonly Command[];
}

const PUSH_LINES = 20;

const keyOf = (scope: string, name: string): string => `${scope}\u0000${name}`;

export class Host {
  private readonly entries = new Map<string, Entry>();
  private readonly left = new Map<string, Unseen[]>();
  private readonly subscribers = new Map<string, Set<Subscriber>>();
  private readonly opening = new Map<string, boolean>();
  private readonly starting = new Set<Promise<void>>();
  private readonly stopper = new AbortController();
  private stopping: number | undefined;
  private wakeSeq = 0;
  private readonly happened = new WeakMap<object, number>();
  private readonly settled = new WeakMap<Took[number], { count: number; shown: boolean }>();
  private nextId = 1;
  private readonly now: () => number;

  constructor(private readonly o: HostOptions) {
    this.now = o.now ?? Date.now;
  }

  tools(): readonly ToolDef[] {
    return TOOLS;
  }

  subscribe(scope: string, sink: WakeSink): () => void {
    let set = this.subscribers.get(scope);
    if (!set) this.subscribers.set(scope, (set = new Set()));
    const sub: Subscriber = { sink, offered: new WeakSet(), busy: false, gone: false };
    set.add(sub);
    this.pump(scope);
    return () => {
      sub.gone = true;
      set.delete(sub);
      if (set.size === 0 && this.subscribers.get(scope) === set) this.subscribers.delete(scope);
    };
  }

  /**
   * Runs one tool call. A caller that takes reports aborts `signal` once the result won't reach
   * whoever made the call (its connection ended, failed or closed, or the call was cancelled).
   * Otherwise the reports the result shows count as shown when the call returns.
   */
  async call(caller: Caller, tool: string, args: unknown, signal?: AbortSignal): Promise<ToolResult> {
    const def = TOOLS.find((t) => t.name === tool);
    if (!def) return refused(`There is no tool \`${tool}\`. The tools are ${TOOLS.map((t) => t.name).join(', ')}.`, { error: 'unknown_tool' });
    try {
      validate(args ?? {}, def.inputSchema);
    } catch (e) {
      if (e instanceof ValidationError) return refused(`The arguments to \`${tool}\` don't fit: ${e.message}.`, { error: 'invalid_argument' });
      throw e;
    }
    const a = (args ?? {}) as Record<string, unknown>;
    try {
      switch (tool) {
        case 'open':
          return await this.open(caller, a);
        case 'list':
          return this.list(caller);
      }
      const name = a.name as string;
      const entry = this.entries.get(keyOf(caller.scope, name));
      if (!entry) return this.noSession(caller, name);
      if (caller.takes) entry.takerUsed = true;
      if (entry.closing && (tool === 'run' || tool === 'send' || tool === 'stop' || tool === 'integrate')) {
        return refused(`Session ${JSON.stringify(name)} is closing, so nothing was ${tool === 'stop' ? 'sent' : 'typed'}. \`close\` with \`force\` makes that close KILL the shell and what it listed, from its next step.`, { error: 'session_exited', session: name });
      }
      if (entry.closeFailed !== undefined && (tool === 'run' || tool === 'send' || tool === 'stop' || tool === 'integrate')) {
        return refused(`Session ${JSON.stringify(name)}'s last close failed partway: ${entry.closeFailed}. Nothing was ${tool === 'stop' ? 'sent' : 'typed'}. \`close\` finishes it, and with \`force\` that close KILLs the shell and what it lists, with no hangup and no grace.`, { error: 'close_failed', session: name });
      }
      switch (tool) {
        case 'run':
          return await this.taking(entry, (held) => this.run(caller, entry, a, signal, held));
        case 'send':
          return await this.taking(entry, (held) => this.send(caller, entry, a, signal, held));
        case 'look':
          return await this.taking(entry, (held) => this.look(caller, entry, a, signal, held));
        case 'read':
          return await this.read(entry, a, signal);
        case 'stop':
          return await this.stop(entry, a, signal);
        case 'integrate':
          return await this.integrate(caller, entry, a, signal);
        case 'close':
          return await this.close(caller, entry, a, signal);
      }
      return refused(`\`${tool}\` isn't handled here.`, { error: 'unknown_tool' });
    } catch (e) {
      if (e instanceof TermError) {
        const text = e.code === 'backend_failure' ? `${capitalized(e.message)}.` : e.message;
        return refused(text, { error: e.code });
      }
      return refused(`\`${tool}\` failed: ${clause((e as Error)?.message ?? String(e))}. ${UNKNOWN_AFTER_FAILURE[tool] ?? 'Nothing was typed or sent.'}`, { error: 'backend_failure' });
    }
  }

  async closeAll(): Promise<void> {
    const deadline = (this.stopping = mono() + STOP_BUDGET_MS);
    this.stopper.abort();
    const closing = [...this.entries.values()];
    for (const e of closing) this.o.log?.(`closing session ${JSON.stringify(e.name)} of scope ${JSON.stringify(e.scope)}`);
    await Promise.all([
      ...closing.map(async (e) => {
        e.closing = true;
        const exitedBefore = e.exited;
        await this.stopClose(e.name, e.scope, () => e.session.close({ deadline }), exitedBefore);
      }),
      ...this.starting,
    ]);
  }

  private async stopClose(name: string, scope: string, close: () => Promise<Closed>, exitedBefore: boolean): Promise<{ exit?: Closed; error?: string }> {
    const which = `session ${JSON.stringify(name)} of scope ${JSON.stringify(scope)}`;
    try {
      const exit = await close();
      if (exit.underway) {
        this.o.log?.(`${which}: the shell ${underwayText(exit, "the stop's wait")}, so processes it started may live on`);
        return { exit };
      }
      const left = [exit.unconfirmed && 'its exit wasn\'t seen', exit.unlisted && (exitedBefore ? 'the shell had already exited, so what it left running couldn\'t be listed' : 'not every process it started could be listed'), exit.unreached?.length && `${exit.unreached.map((g) => `${g.signal} to group ${g.pgid} (${g.error})`).join(', ')} weren't delivered`].filter(Boolean);
      this.o.log?.(left.length ? `${which} closed, but ${left.join('; ')}: processes it started may live on` : `${which} closed`);
      return { exit };
    } catch (err) {
      const error = (err as Error)?.message ?? String(err);
      this.o.log?.(`closing ${which} failed: ${error}`);
      return { error };
    }
  }

  private noSession(caller: Caller, name: string): ToolResult {
    const here = [...this.entries.values()].filter((e) => e.scope === caller.scope);
    if (caller.takes) for (const e of here) e.takerUsed = true;
    const names = here.map((e) => e.name);
    return refused(
      `No session named ${JSON.stringify(name)} is open in scope ${JSON.stringify(caller.scope)}, and none is opened for you. ` +
        `${names.length ? `Open here: ${names.join(', ')}.` : 'None is open here.'} ` +
        `\`open\` makes one. This daemon started at ${new Date(this.o.startedAt).toISOString()}, and no session outlives the daemon that held it.`,
      { error: 'session_not_found', session: name, open: names },
    );
  }

  private waitMs(a: Record<string, unknown>): number {
    return Math.round(((a.wait as number | undefined) ?? WAIT_DEFAULT_S) * 1000);
  }

  private regex(pattern: string, arg: string, notDone: string): RegExp {
    try {
      return compileUserRegex(pattern);
    } catch (err) {
      if (err instanceof TermError) throw new TermError(err.code, `\`${arg}\`: ${clause(err.message)}. ${notDone[0]!.toUpperCase()}${notDone.slice(1)}.`);
      throw err;
    }
  }

  private async open(caller: Caller, a: Record<string, unknown>): Promise<ToolResult> {
    const name = a.name as string;
    if (!SESSION_NAME_RE.test(name)) return refused(`${JSON.stringify(name)} isn't a session name: 1 to 64 letters, digits, ".", "_" or "-".`, { error: 'invalid_argument' });
    const k = keyOf(caller.scope, name);
    const existing = this.entries.get(k);
    if (existing && caller.takes) existing.takerUsed = true;
    if (!existing && caller.takes && this.opening.has(k)) this.opening.set(k, true);
    if (existing || this.opening.has(k)) return refused(`A session named ${JSON.stringify(name)} is already open in this scope, or opening. Use it, or \`close\` it first.`, { error: 'session_exists', session: name });
    if (this.stopping !== undefined) return refused('The daemon is stopping, so no session opens.', { error: 'backend_failure' });
    const cols = (a.cols as number | undefined) ?? 120;
    const rows = (a.rows as number | undefined) ?? 40;
    const fits = RESULT_MAX_CHARS - SCREEN_ROOM_CHARS;
    if (screenChars(cols, rows) > fits) {
      const maxRows = Math.floor(fits / (cols + 1));
      const maxCols = Math.floor(fits / rows) - 1;
      return refused(
        `A terminal of ${cols} by ${rows} can show a screen of ${screenChars(cols, rows)} characters, more than a result can carry whole ` +
          `(${RESULT_MAX_CHARS}, less ${SCREEN_ROOM_CHARS} for its other lines), so a full-screen program's status bar and prompt would be cut off. ` +
          `${maxRows >= 1 ? `At ${cols} columns, up to ${maxRows} rows fit` : `No height fits at ${cols} columns`}; ${maxCols >= 1 ? `at ${rows} rows, up to ${maxCols} columns` : `no width fits at ${rows} rows`}.`,
        { error: 'invalid_argument', fits: { cols: maxCols, rows: maxRows } },
      );
    }
    const raw = (a.cwd as string | undefined) ?? '~';
    const cwd = raw === '~' ? os.homedir() : raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : raw;
    if (!path.isAbsolute(cwd)) return refused(`The directory ${JSON.stringify(raw)} must be absolute, "~", or start with "~/".`, { error: 'invalid_argument' });
    this.opening.set(k, false);
    let started!: () => void;
    const start = new Promise<void>((r) => (started = r));
    this.starting.add(start);
    try {
      return await this.opened(caller, name, k, cwd, cols, rows, a);
    } finally {
      this.opening.delete(k);
      this.starting.delete(start);
      started();
    }
  }

  private async opened(caller: Caller, name: string, k: string, cwd: string, cols: number, rows: number, a: Record<string, unknown>): Promise<ToolResult> {
    const session = await this.o.openSession({
      name,
      shell: this.o.shell,
      cwd,
      cols,
      rows,
      env: this.o.env,
      parent: this.o.sessionsDir,
      nextCommandId: () => this.nextId++,
      waitMs: this.waitMs(a),
      signal: this.stopper.signal,
      ...(this.o.oomScoreAdj ? { oomScoreAdj: this.o.oomScoreAdj } : {}),
      ...(this.o.log ? { log: this.o.log } : {}),
    });
    if (this.stopping !== undefined) {
      this.o.log?.(`closing session ${JSON.stringify(name)} of scope ${JSON.stringify(caller.scope)}, which was still opening`);
      const { exit, error } = await this.stopClose(name, caller.scope, () => session.close({ force: true, deadline: this.stopping! }), false);
      const how =
        error !== undefined
          ? `, and closing its shell failed: ${clause(error)}, so whether it ended isn't known`
          : exit?.underway
            ? `, and its shell ${underwayText(exit, "the stop's wait")}`
            : exit?.unconfirmed
              ? `, and its shell ${unconfirmedText(exit)}`
              : ', so its shell is closed';
      return refused(`The daemon stopped while this session started${how}.`, { error: 'backend_failure' });
    }
    const entry: Entry = { scope: caller.scope, name, session, cursor: 0, unseen: new Map(), watches: new Map(), dying: undefined, closing: false, closeFailed: undefined, settling: new Set(), latest: new Map(), off: () => {}, takerUsed: caller.takes || this.opening.get(k) === true, exited: false, finished: false, left: [] };
    entry.off = session.onEvent((ev) => this.onEvent(entry, ev));
    this.entries.set(k, entry);
    const front = session.front();
    const kind = session.kind === 'none' ? `${path.basename(this.o.shell)}, with no integration: its commands' statuses can't be known` : session.kind;
    const text = `${this.status(entry, front)}\nOpened ${JSON.stringify(name)}: ${kind}, pid ${session.pid}.${front.state === 'prompt' || front.state === 'unknown' ? '' : ` It isn't at its prompt yet: ${frontText(front, this.now())}.`}`;
    return ok(text, { session: name, pid: session.pid, shell: session.kind, front });
  }

  private list(caller: Caller): ToolResult {
    const mine = [...this.entries.values()].filter((e) => e.scope === caller.scope);
    if (caller.takes) for (const e of mine) e.takerUsed = true;
    const left = this.left.get(caller.scope) ?? [];
    const none = `No session is open in scope ${JSON.stringify(caller.scope)}.`;
    if (!mine.length && !left.length) return ok(none, { sessions: [] });
    const now = this.now();
    const rows = mine.map((e) => {
      const front = e.session.front();
      return { e, front, line: `${e.name}: ${frontText(front, now)} · ${dirText(e.session.cwd())}${e.unseen.size ? ` · ${reportsText(e.unseen.size)}` : ''}` };
    });
    const pending = [...rows.flatMap((r) => [...r.e.unseen.values()].map((u) => ({ e: r.e as Entry | undefined, u }))), ...left.map((u) => ({ e: undefined, u }))].sort((a, b) => a.u.at - b.u.at);
    const build = (n: number): { joined: string; ends: number[] } => {
      let joined = rows.length ? rows.slice(0, n).map((r) => r.line).join('\n') : none;
      if (n < rows.length) joined += `\n… ${rows.length - n} more session${rows.length - n === 1 ? '' : 's'}, listed in structuredContent`;
      if (pending.length) joined += '\n\nNot yet seen:';
      const ends = pending.map((p) => (joined += `\n${p.u.lines.join('\n')}`).length);
      return { joined, ends };
    };
    let shownRows = rows.length;
    let built = build(shownRows);
    while (pending.length && shownRows > 0 && built.ends[0]! > fittedLength(built.joined)) built = build(--shownRows);
    const { joined, ends } = built;
    const text = fitted(joined);
    const kept = fittedLength(joined);
    const shown = pending.filter((_, i) => ends[i]! <= kept);
    if (caller.takes) for (const p of shown) this.forget(p.e, p.u);
    return ok(text, {
      sessions: rows.map((r) => ({ name: r.e.name, front: r.front, cwd: r.e.session.cwd() })),
      unseen: shown.map((p) => p.u.lines.join('\n')),
    });
  }

  private async run(caller: Caller, e: Entry, a: Record<string, unknown>, signal: AbortSignal | undefined, held: Held): Promise<ToolResult> {
    const deadline = mono() + WAIT_MAX_S * 1000;
    const notify = a.notify_on !== undefined ? this.regex(a.notify_on as string, 'notify_on', 'nothing was typed') : undefined;
    const r = await e.session.run(a.command as string, { waitMs: this.waitMs(a), take: caller.takes, ...(signal ? { signal } : {}) });
    held.took = r.took;
    if (r.kind === 'running' && notify && caller.pushes && !e.closing) e.watches.set(e.session.watch(notify, r.command.from, r.command.id), { key: this.pushKey(e, r.command.id, 'match'), command: r.command.id });
    if (signal?.aborted) return this.cancelled(held);
    if (e.closing) return this.closed(e, held, r.kind === 'refused' ? 'Nothing was typed.' : typedText(r.command), r.kind === 'refused' ? [] : endOf(r.command));
    if (r.kind === 'refused' && r.tooLong) {
      const where = r.front.state === 'prompt' && r.front.within ? `in the shell within ${quoted(r.front.within.argv)}` : 'in a shell given the integration';
      return refused(
        `${this.status(e, r.front)}\nNothing was typed: ${where}, \`run\` types the text as one line, and this one would type as ${r.tooLong.typed} characters, over the ${r.tooLong.max} it takes. Split it into shorter runs, or copy a script over and run that.`,
        { error: 'invalid_argument', tooLong: r.tooLong, front: r.front },
      );
    }
    if (r.kind === 'refused') return refused(`${this.status(e, r.front)}\nNothing was typed: ${refusalAdvice(r.front, 'run')}`, { error: r.front.state === 'unknown' ? 'front_unknown' : 'not_at_prompt', front: r.front });
    const c = r.command;
    const out = e.session.lines(c.from, c.to);
    const search = r.kind === 'ended' && notify ? await firstMatch(notify, out, deadline, () => signal?.aborted === true || e.closing) : undefined;
    if (signal?.aborted) return this.cancelled(held);
    if (e.closing) return this.closed(e, held, typedText(c), endOf(c));
    if (caller.takes && out.from <= e.cursor) e.cursor = Math.max(e.cursor, out.to - (r.kind === 'ended' ? 0 : out.live));
    const found = search?.match;
    const left = search && !found && search.to < out.to ? [`\`notify_on\` searched lines ${out.from} to ${search.to} ${RAN_OUT}; \`read\` with \`match\` and \`lines: [${search.to}, ${out.to}]\` searches the rest.`] : [];
    if (search && !found && search.clipped) left.push(`\`notify_on\` found no match: ${headOnlyText(search.clipped)}.`);
    const head = [this.status(e, r.front, c), ...(found ? [matchedText(found)] : []), ...left].join('\n');
    const tail = r.kind === 'running'
      ? `\nIt keeps running. ${caller.pushes ? 'Its end will be reported to you, or ' : ''}\`look\` with \`until: "end"\` waits for it; \`stop\` stops it.`
      : '';
    const budget = RESULT_MAX_CHARS - head.length - tail.length - 1;
    return ok(`${head}\n${this.output(out, budget)}${tail}`, {
      command: c,
      front: r.front,
      running: r.kind === 'running',
      exitCode: c.end?.stopped || c.end?.stoppedUnknown ? null : (c.end?.status ?? null),
      ...(c.end?.stopped ? { stopped: true } : {}),
      ...(c.end?.stoppedUnknown ? { stoppedUnknown: true } : {}),
      ...(c.end?.unfollowed ? { unfollowed: true } : {}),
      ...outputValue(out.lines, budget, out.continues?.map((n) => n - out.from)),
      ...(out.dropped ? { outputDropped: out.dropped } : {}),
    });
  }

  private async send(caller: Caller, e: Entry, a: Record<string, unknown>, signal: AbortSignal | undefined, held: Held): Promise<ToolResult> {
    const text = (a.text as string | undefined) ?? '';
    const keys = (a.keys as string[] | undefined) ?? [];
    const paste = a.paste === true;
    try {
      inputBytes(undefined, keys);
    } catch (err) {
      if (err instanceof TermError) return refused(`\`keys\`: ${err.message}. Nothing was typed.`, { error: err.code });
      throw err;
    }
    if (text === '' && keys.length === 0) return refused('Nothing to send: give `text`, `keys`, or both.', { error: 'invalid_argument' });
    if (paste && text === '') return refused('Nothing was typed: `paste` sends `text` as a paste, so it needs `text`.', { error: 'invalid_argument' });
    if (paste && text.includes(PASTE_END)) return refused('Nothing was typed: `text` holds the bracketed-paste end marker, ESC [ 2 0 1 ~, which would end the paste early.', { error: 'invalid_argument' });
    if (paste && /[\x03\x1a\x1c]/.test(text)) return refused('Nothing was typed: `text` holds Ctrl-C, Ctrl-Z or Ctrl-\\, which the terminal can act on itself, as a signal, rather than pass inside the paste. `keys` sends them.', { error: 'invalid_argument' });
    const until = a.wait_for !== undefined ? this.regex(a.wait_for as string, 'wait_for', 'nothing was typed') : undefined;
    const r = await e.session.send(text, { waitMs: this.waitMs(a), keys, ...(paste ? { paste } : {}), take: caller.takes, ...(until ? { until } : {}), ...(signal ? { signal } : {}) });
    held.took = r.took;
    if (signal?.aborted) return this.cancelled(held);
    if (e.closing || r.by === 'closed') return this.closed(e, held, [r.sent ? 'Its input was typed.' : 'Nothing was typed.', ...r.ended.map(endedLine)].join(' '), r.ended);
    if (!r.sent && r.by === 'paste_off') {
      return refused(`${this.status(e, r.front)}\nNothing was typed: the program in front hasn't turned bracketed paste on. \`send\` without \`paste\` types the text.`, { error: 'invalid_argument', front: r.front });
    }
    if (!r.sent && r.by === 'timeout' && r.front.state !== 'exited') {
      return refused(
        `${this.status(e, r.front)}\nNothing was typed: the shell hasn't finished drawing its prompt after ${duration(this.now() - r.front.since)}, and keys sent before a line editor has the terminal would reach the terminal's own line editing instead. ${this.waitMs(a) >= WAIT_MAX_S * 1000 ? '`look` shows what is in front.' : '`send` again with a longer `wait`.'}`,
        { error: 'not_at_prompt', front: r.front },
      );
    }
    if (!r.sent) return refused(`${this.status(e, r.front)}\nNothing was sent: the shell has exited.`, { error: 'session_exited', front: r.front });
    if (caller.takes && !r.screen && r.lines.from <= e.cursor) e.cursor = Math.max(e.cursor, r.lines.to - r.lines.live);
    const parts = [this.status(e, r.front)];
    for (const c of r.ended) parts.push(endedLine(c));
    if (r.by === 'timeout') parts.push(until ? searchEndedText('send', r, false, this.unsearched(e, r)) : 'Output was still changing when the wait ended.');
    if (r.matched) parts.push(matchedText(r.matched));
    const used = parts.join('\n').length + 1;
    parts.push(r.screen ? screenText(r.screen, RESULT_MAX_CHARS - used) : this.output(r.lines, RESULT_MAX_CHARS - used));
    return ok(parts.join('\n'), { front: r.front, by: r.by, ended: r.ended, ...(r.matched ? { matched: r.matched } : {}), lines: { from: r.lines.from, to: r.lines.to } });
  }

  private async look(caller: Caller, e: Entry, a: Record<string, unknown>, signal: AbortSignal | undefined, held: Held): Promise<ToolResult> {
    if (a.until !== undefined && a.match !== undefined) return refused('Give `until` or `match`, not both.', { error: 'invalid_argument' });
    const parts: string[] = [];
    let ended: Command[] = [];
    let front: Front = e.session.front();
    if (a.until !== undefined || a.match !== undefined) {
      const pattern = a.match !== undefined ? this.regex(a.match as string, 'match', 'nothing was waited for') : undefined;
      const until = pattern ? { kind: 'match' as const, pattern } : { kind: a.until as 'end' | 'input' };
      const from = e.cursor;
      const w = await e.session.wait(until, { waitMs: this.waitMs(a), from, take: caller.takes, ...(signal ? { signal } : {}) });
      held.took = w.took;
      if (signal?.aborted) return this.cancelled(held);
      if (e.closing || w.by === 'closed') return this.closed(e, held, w.ended.map(endedLine).join(' '), w.ended);
      front = w.front;
      ended = w.ended;
      for (const c of w.ended) parts.push(endedLine(c));
      if (w.matched) parts.push(matchedText(w.matched));
      if (w.by === 'timeout') {
        if (pattern) {
          if (caller.pushes) {
            const key = `${e.scope}/${e.name}/look`;
            for (const [id, watch] of e.watches) if (watch.key === key) (e.session.unwatch(id), e.watches.delete(id));
            e.watches.set(e.session.watch(pattern, from), { key, command: undefined });
          }
          parts.push(searchEndedText('look', w, caller.pushes, this.unsearched(e, w)));
        } else parts.push(`The wait ended first. ${laterText(a.until as 'end' | 'input', caller.pushes, e.session.current() !== undefined, front)}`);
      }
    }
    const lines = e.session.lines(e.cursor);
    const screen = e.session.screen();
    const pending = [...e.unseen.values()].sort((x, y) => x.at - y.at);
    let before = [this.status(e, front), ...parts].join('\n');
    const ends = pending.map((u) => (before += `\n${u.lines.join('\n')}`).length);
    const room = RESULT_MAX_CHARS - before.length - 1;
    const full = `${before}\n${screen.alt ? screenText(screen, room) : lines.lines.length ? this.output(lines, room) : '(no new output)'}`;
    const text = fitted(full);
    const kept = fittedLength(full);
    const shown = pending.filter((_, i) => ends[i]! <= kept);
    if (caller.takes) {
      if (!screen.alt) e.cursor = Math.max(e.cursor, lines.to - lines.live);
      for (const u of shown) this.forget(e, u);
    }
    return ok(text, { front, ...(ended.length ? { ended } : {}), unseen: shown.map((u) => u.lines.join('\n')), lines: { from: lines.from, to: lines.to } });
  }

  private async read(e: Entry, a: Record<string, unknown>, signal: AbortSignal | undefined): Promise<ToolResult> {
    const deadline = mono() + WAIT_MAX_S * 1000;
    let from = 0;
    let to: number | undefined;
    let what = 'the session\'s output';
    if (a.command !== undefined && a.lines !== undefined) return refused('Give `command` or `lines`, not both: `lines` within a command\'s own range reads part of it.', { error: 'invalid_argument' });
    if (a.command !== undefined) {
      const c = e.session.command(a.command as number);
      if (!c) return refused(`Session ${JSON.stringify(e.name)} has no command ${String(a.command)} it still knows of.`, { error: 'run_not_found' });
      from = c.from;
      to = c.to;
      what = `command ${c.id}'s output`;
    } else if (a.lines !== undefined) {
      const l = a.lines as number[];
      if (l.length !== 2 || l[0]! > l[1]!) return refused('`lines` takes two line numbers, [from, to], with from no greater than to.', { error: 'invalid_argument' });
      from = l[0]!;
      to = l[1]!;
      what = `lines ${from} to ${to}`;
    }
    const lines = e.session.lines(from, to);
    const head = `${this.status(e, e.session.front())}\n${what}, lines ${lines.from} to ${lines.to}:`;
    if (a.match === undefined) return ok(`${head}\n${this.output(lines, RESULT_MAX_CHARS - head.length - 1)}`, { from: lines.from, to: lines.to, dropped: lines.dropped });
    const re = this.regex(a.match as string, 'match', 'nothing was read');
    const ctx = (a.context as number | undefined) ?? 2;
    const hits: number[] = [];
    let clipped = 0;
    let searched = lines.lines.length;
    for (let i = 0; i < lines.lines.length; i++) {
      if (signal?.aborted) return CANCELLED;
      if (e.closing) return closedMeanwhile(e);
      if (mono() >= deadline) {
        searched = i;
        break;
      }
      const t = testBounded(re, lines.lines[i]!);
      if (t.clipped) clipped++;
      if (t.matched) hits.push(i);
      await turn();
    }
    const isHit = new Set(hits);
    const out: string[] = [];
    let last = -2;
    for (const h of hits) {
      for (let i = Math.max(last + 1, h - ctx); i <= Math.min(lines.lines.length - 1, h + ctx); i++) {
        if (i !== last + 1 && out.length) out.push('--');
        out.push(`${lines.from + i}${isHit.has(i) ? ':' : '-'} ${lines.lines[i]}`);
        last = i;
      }
    }
    const body = { from: 0, to: out.length, lines: out, dropped: lines.dropped, live: 0 };
    const rest = lines.from + searched;
    const left = searched < lines.lines.length ? `; searched lines ${lines.from} to ${rest} ${RAN_OUT}; \`read\` with \`match\` and \`lines: [${rest}, ${lines.to}]\` searches the rest` : '';
    const counted = `${head}\n${hits.length} matching line${hits.length === 1 ? '' : 's'}${clipped ? `; ${headOnlyText(clipped)}` : ''}${left}`;
    return ok(`${counted}\n${linesText(body, RESULT_MAX_CHARS - counted.length - 1, 'narrow `lines` or the pattern')}`, { matches: hits.map((i) => lines.from + i), ...(left ? { unsearched: { from: rest, to: lines.to } } : {}) });
  }

  private async stop(e: Entry, a: Record<string, unknown>, signal: AbortSignal | undefined): Promise<ToolResult> {
    const name = a.signal === undefined ? undefined : `SIG${(a.signal as string).toUpperCase().replace(/^SIG/, '')}`;
    if (name !== undefined && !(name in os.constants.signals)) return refused(`${JSON.stringify(a.signal)} isn't a signal this system has. Nothing was sent.`, { error: 'invalid_argument' });
    const r = await e.session.stop(name as NodeJS.Signals | undefined, signal ? { abort: signal } : {});
    if (r.cancelled || signal?.aborted) return CANCELLED;
    if (e.closing) return closedMeanwhile(e, r.steps.length ? `Sent before it closed: ${r.steps.map((s) => s.sent).join(', ')}.` : 'Nothing was sent.');
    const now = this.now();
    const steps = r.steps.map((s) =>
      s.refused
        ? `${s.sent} wasn't delivered${s.to ? ` to ${quoted(s.to.argv)}` : ''} (${s.refused}), so no further step was taken: now ${frontText(s.front, now)}.`
        : s.withheld
          ? `${s.sent} wasn't sent${s.to ? ` to ${quoted(s.to.argv)}` : ''}: the shell's processes couldn't be listed, so its group couldn't be confirmed as still the shell's, and no further step was taken: now ${frontText(s.front, now)}.`
          : `Sent ${s.sent}${s.to ? ` to ${quoted(s.to.argv)}` : ''}: now ${frontText(s.front, now)}.${s.stopped ? ' The job is stopped: `jobs` lists it, and `run fg` or `run bg` continues it.' : ''}`,
    );
    const farSignal = r.within === true && a.signal !== undefined;
    if (farSignal) {
      const local = (r.front.state === 'prompt' || r.front.state === 'running') && r.front.within ? quoted(r.front.within.argv) : 'the local program';
      steps.push(`Nothing was sent: a signal would reach ${local}, not the job in the shell within it. \`stop\` without \`signal\` types Ctrl-C there.`);
    } else if (!r.steps.length) steps.push(`Nothing was sent: ${r.front.state === 'unknown' ? refusalAdvice(r.front, 'stop') : `${frontText(r.front, now)}.`}`);
    if (r.next === 'close') steps.push('What runs is the shell itself, or a job that outlived KILL: only `close` ends it.');
    const structured = { steps: r.steps, front: r.front, ...(r.next ? { next: r.next } : {}), ...(r.within ? { within: true } : {}) };
    const notSent = farSignal || r.steps.some((s) => s.refused || s.withheld) || (r.steps.length === 0 && (a.signal !== undefined || r.front.state === 'unknown'));
    const text = [this.status(e, r.front), ...steps].join('\n');
    return notSent ? refused(text, { error: 'not_sent', ...structured }) : ok(text, structured);
  }

  private async integrate(caller: Caller, e: Entry, a: Record<string, unknown>, signal: AbortSignal | undefined): Promise<ToolResult> {
    const before = caller.takes ? e.session.lines(e.cursor) : undefined;
    const r = await e.session.integrate({ waitMs: this.waitMs(a), ...(signal ? { signal } : {}) });
    if (signal?.aborted) return CANCELLED;
    if (e.closing || (r.kind === 'incomplete' && r.by === 'closed')) return closedMeanwhile(e);
    const head = this.status(e, r.front);
    switch (r.kind) {
      case 'integrated': {
        const printed = r.printed?.length ? `\nWhile taking the hooks, the shell printed:\n${r.printed.join('\n')}` : '';
        const said = `\nThe shell in front, ${r.shell} ${r.version}, now has the session's integration. \`run\` types there, with statuses, until that shell exits, or until the local program it was reached through ends or leaves the terminal. Then \`run\` goes back to the shell it was typed from.${printed}`;
        const shown = before?.lines.length ? `\n${this.output(before, Math.max(0, RESULT_MAX_CHARS - head.length - said.length - 1))}` : '';
        if (before) e.cursor = Math.max(e.cursor, e.session.lines(e.cursor).to - 1);
        return ok(
          `${head}${shown}${said}`,
          { integrated: { shell: r.shell, version: r.version, ...(r.printed?.length ? { printed: r.printed } : {}) }, front: r.front },
        );
      }
      case 'refused':
        if (r.integrating) return refused(`${head}\nNothing was typed: another \`integrate\` is running in this session. Its result says how it went.`, { error: 'not_sent', integrating: true, front: r.front });
        if (r.sent) return refused(`${head}\nNothing was typed: a line sent at this prompt hasn't started yet, and what is in front may be a question, such as a password, that anything typed would answer. \`look\` until the shell it reaches shows its prompt, then call \`integrate\` again.`, { error: 'not_at_prompt', sent: true, front: r.front });
        if (r.canonical) return refused(`${head}\nNothing was typed: what's in front reads a whole line itself, such as a password or a yes/no question, or a shell without a line editor. At a question, answer it, then \`look\` until a shell prompt shows and call \`integrate\` again. At a shell prompt, that shell has no line editor, and \`integrate\` can't give it the integration.`, { error: 'not_at_prompt', canonical: true, front: r.front });
        if (r.unread) return refused(`${head}\nNothing was typed: this terminal's modes couldn't be read, so whether what's in front reads a whole line itself, such as a password question, couldn't be seen. \`integrate\` again, or \`look\`.`, { error: 'front_unknown', unread: true, front: r.front });
        if (r.unlisted) return refused(`${head}\nNothing was typed: what holds this terminal, or its processes, couldn't be read, so the program a shell there is reached through couldn't be known. \`integrate\` again, or \`look\`.`, { error: 'front_unknown', unlisted: true, front: r.front });
        if (r.front.state === 'exited') return refused(`${head}\nNothing was typed: ${refusalAdvice(r.front, 'integrate')}`, { error: 'session_exited', front: r.front });
        if (r.front.state === 'unknown') return refused(`${head}\nNothing was typed: ${refusalAdvice(r.front, 'integrate')}`, { error: 'front_unknown', front: r.front });
        return refused(`${head}\nNothing was typed: the shell in front has the session's integration already, so \`run\` works there.`, { error: 'already_integrated', front: r.front });
      case 'unsupported':
        return refused(
          `${head}\nThe shell in front${r.shell ? `, ${r.shell},` : ''} gets no integration: only bash, zsh and fish do. It answered the probe line, and a second line that asks its name. Nothing more was typed. \`send\` types into it.`,
          { error: 'unsupported_shell', ...(r.shell ? { shell: r.shell } : {}), front: r.front },
        );
      case 'incomplete': {
        const what =
          r.by === 'exited'
            ? r.ended !== undefined
              ? `The program the shell is reached through, ${quoted(r.ended)}, ended before ${r.step === 'probe' ? 'a shell answered the probe line' : 'the hooks were all typed and a prompt with them was drawn'}. Nothing more was typed.`
              : r.front.state === 'exited'
              ? 'The session\'s shell exited before the integration was complete.'
              : r.step === 'probe'
                ? 'What the probe line was typed into ended before a shell answered it, and the shell below is back at its prompt. Nothing more was typed.'
                : 'What the hooks were typed into ended before it drew a prompt with them, and the shell below is back at its prompt. Nothing more was typed.'
            : r.step === 'probe'
              ? 'The probe line was typed, and no shell answered it within the wait, so nothing more was typed. The shell in front has no integration.'
              : 'The hooks were typed in part or whole, and no prompt with them was drawn within the wait. Nothing more is typed. If their last part was typed, a prompt drawn later still gives that shell the integration, and the status line then names what it runs within.';
        return refused(`${head}\n${what}`, { error: 'incomplete', step: r.step, by: r.by, ...(r.ended !== undefined && { ended: r.ended }), front: r.front });
      }
    }
  }

  private async close(caller: Caller, e: Entry, a: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> {
    e.closing = true;
    let exit: Closed;
    try {
      [exit] = await Promise.all([e.session.close({ force: a.force === true, deadline: mono() + WAIT_MAX_S * 1000 }), Promise.all(e.settling)]);
    } catch (err) {
      if (!e.finished) {
        e.closing = false;
        e.closeFailed = clause((err as Error)?.message ?? String(err));
      }
      throw err;
    }
    if (exit.underway) return ok(`[${e.name} · still closing]\nThe shell ${underwayText(exit, "this call's wait")}.`, { session: e.name, exit });
    const how = exit.unconfirmed ? unconfirmedText(exit) : exitText(exit);
    const unlisted = exit.unlisted ? " The session couldn't list every process it started, so jobs it started may live on." : '';
    const unreached = exit.unreached?.length ? ` These signals weren't delivered: ${exit.unreached.map((g) => `${g.signal} to group ${g.pgid} (${g.error})`).join(', ')}. Their processes may live on.` : '';
    let full = `[${e.name} · closed]\nThe shell ${how}.${unlisted}${unreached}`;
    if (e.finished) {
      const listed = (this.left.get(e.scope) ?? []).filter((u) => e.left.includes(u)).length;
      if (listed) full += `\n${listed === 1 ? 'A report about this session that no call showed is' : `${listed} reports about this session that no call showed are`} in \`list\`.`;
      return ok(fitted(full), { session: e.name, exit });
    }
    e.finished = true;
    e.off();
    const k = keyOf(e.scope, e.name);
    if (this.entries.get(k) === e) this.entries.delete(k);
    const pending = [...e.unseen.values()].sort((x, y) => x.at - y.at);
    if (pending.length) full += '\n\nNot yet seen:';
    const ends = pending.map((u) => (full += `\n${u.lines.join('\n')}`).length);
    const kept = fittedLength(full);
    const lost = signal?.aborted === true;
    const shown = lost ? [] : pending.filter((_, i) => ends[i]! <= kept);
    if (caller.takes) for (const u of shown) e.unseen.delete(u.wake.key);
    const closer = caller.takes ? (lost ? 'a call that was cancelled or lost its connection' : undefined) : e.takerUsed ? 'a caller that takes no reports' : undefined;
    if (closer) this.leave(e, `closed by ${closer}; the shell ${how}`);
    else if (caller.takes && e.unseen.size > 0) this.leave(e, undefined);
    const unseen = shown.map((u) => u.lines.join('\n'));
    return ok(fitted(full), { session: e.name, exit, ...(unseen.length ? { unseen } : {}) });
  }

  private async taking(e: Entry, call: (held: Held) => Promise<ToolResult>): Promise<ToolResult> {
    const held: Held = { took: [], shows: 'all' };
    let done!: () => void;
    const settling = new Promise<void>((r) => (done = r));
    e.settling.add(settling);
    try {
      return await call(held);
    } catch (err) {
      held.shows = 'none';
      throw err;
    } finally {
      try {
        this.settle(e, held);
      } finally {
        e.settling.delete(settling);
        done();
      }
    }
  }

  private cancelled(held: Held): ToolResult {
    held.shows = 'none';
    return CANCELLED;
  }

  private closed(e: Entry, held: Held, happened: string, ended: readonly Command[]): ToolResult {
    held.shows = ended;
    return closedMeanwhile(e, happened, [...ended]);
  }

  private settle(e: Entry, held: Held): void {
    let dying: number | undefined;
    for (const ev of held.took) {
      const s = this.settled.get(ev) ?? { count: 0, shown: false };
      this.settled.set(ev, s);
      s.count++;
      if (held.shows === 'all' || (held.shows !== 'none' && ev.kind === 'ended' && held.shows.includes(ev.command))) s.shown = true;
      const front = ev.kind === 'waiting' ? e.session.front() : undefined;
      const over = ev.kind === 'waiting' && (e.closing || front?.state !== 'waiting' || front.process.pgid !== ev.front.process.pgid || front.since !== ev.front.since);
      if (s.count === ev.takers && !s.shown && !over) this.onEvent(e, { ...ev, taken: false }, { dying, at: this.happened.get(occurrenceOf(ev)) ?? ++this.wakeSeq });
      dying = ev.kind === 'ended' && ev.command.end?.status === undefined && !ev.command.end?.unfollowed ? ev.command.id : undefined;
    }
  }

  private unsearched(e: Entry, r: { unsearched?: number; unsearchedFrom?: number }): { from: number; to: number; rows: number } | undefined {
    if (!r.unsearched || r.unsearchedFrom === undefined) return undefined;
    const to = e.session.lines(r.unsearchedFrom).to;
    return { from: r.unsearchedFrom, to, rows: Math.max(0, r.unsearched - (to - r.unsearchedFrom)) };
  }

  private status(e: Entry, front: Front, command?: Command): string {
    return statusLine({ session: e.name, front, cwd: e.session.cwd(), ...(command ? { command } : {}), unseen: e.unseen.size, now: this.now() });
  }

  private output(l: Lines, budget: number): string {
    return linesText(l, budget, `\`read\` with a range of \`lines\` within [${l.from}, ${l.to}] gives more`);
  }

  private pushKey(e: Entry, command: number | undefined, kind?: 'match'): string {
    return `${e.scope}/${e.name}/${command ?? 'shell'}${kind ? `/${kind}` : ''}`;
  }

  private onEvent(e: Entry, ev: SessionEvent, restored?: { dying: number | undefined; at: number }): void {
    if (ev.kind === 'exited') e.exited = true;
    if (!restored && ev.kind !== 'match' && (ev.taken || ev.kind === 'ended')) e.unseen.delete(this.pushKey(e, ev.kind === 'ended' ? ev.command.id : ev.kind === 'waiting' ? ev.front.command : e.dying));
    if (e.closing && !restored) return;
    const dying = restored ? restored.dying : e.dying;
    if (!restored) e.dying = ev.kind === 'ended' && ev.command.end?.status === undefined && !ev.command.end?.unfollowed ? ev.command.id : undefined;
    if (ev.kind === 'ended') for (const [id, w] of e.watches) if (w.command === ev.command.id) (e.session.unwatch(id), e.watches.delete(id));
    this.retire(e);
    let at: number | undefined;
    if (ev.kind !== 'match') {
      const about = ev.kind === 'ended' ? ev.command.id : ev.kind === 'waiting' ? ev.front.command : dying;
      const key = this.pushKey(e, about);
      if (restored) {
        if (about !== undefined && !e.session.command(about)) return;
        if ((e.latest.get(key)?.at ?? 0) > restored.at) return;
        at = restored.at;
      } else {
        at = ++this.wakeSeq;
        this.happened.set(occurrenceOf(ev), at);
        e.latest.set(key, { at, command: about });
        if (ev.taken) return;
      }
    }
    const withTail = (status: string, c?: Command): string => (e.closing ? status : `${status}\n${this.tailText(e, status, c)}`);
    let wake: Wake;
    let command: number | undefined;
    switch (ev.kind) {
      case 'ended': {
        const status = this.status(e, e.session.front(), ev.command);
        command = ev.command.id;
        wake = { scope: e.scope, session: e.name, tag: 'terminal:ended', key: this.pushKey(e, ev.command.id), text: withTail(status, ev.command) };
        break;
      }
      case 'waiting': {
        const status = this.status(e, ev.front);
        command = ev.front.command;
        wake = { scope: e.scope, session: e.name, tag: 'terminal:waiting', key: this.pushKey(e, ev.front.command), text: withTail(status) };
        break;
      }
      case 'exited': {
        const status = `[${e.name} · the shell ${exitText(ev.exit)}]`;
        command = dying;
        wake = { scope: e.scope, session: e.name, tag: 'terminal:exited', key: this.pushKey(e, dying), text: withTail(status) };
        break;
      }
      case 'match': {
        const w = e.watches.get(ev.watch);
        if (w === undefined) return;
        e.watches.delete(ev.watch);
        command = w.command;
        wake = { scope: e.scope, session: e.name, tag: 'terminal:match', key: w.key, text: `${this.status(e, e.session.front())}\n${matchedText(ev.match)}` };
        break;
      }
    }
    wake.text = fitted(wake.text);
    const lines = wake.text.split('\n');
    const seq = ++this.wakeSeq;
    e.unseen.set(wake.key, { seq, at: at ?? seq, wake, lines: wake.tag === 'terminal:match' ? lines.slice(0, 2) : lines.slice(0, 1), command });
    if (!e.closing) this.pump(e.scope);
  }

  private retire(e: Entry): void {
    for (const [k, u] of e.unseen) if (u.command !== undefined && !e.session.command(u.command)) e.unseen.delete(k);
    for (const [k, l] of e.latest) if (l.command !== undefined && !e.session.command(l.command)) e.latest.delete(k);
  }

  private tailText(e: Entry, status: string, c: Command | undefined = e.session.current() ?? e.session.last()): string {
    const screen = e.session.screen();
    if (screen.alt) return screenText(screen, RESULT_MAX_CHARS - status.length - 1);
    const all = e.session.lines(c?.from ?? 0, c?.to);
    const l = { ...all, from: Math.max(all.from, all.to - PUSH_LINES), lines: all.lines.slice(-PUSH_LINES), dropped: 0 };
    return linesText(l, RESULT_MAX_CHARS - status.length - 1, c ? `\`read\` with \`command: ${c.id}\` gives more of it` : '`read` gives earlier lines');
  }

  private pump(scope: string): void {
    for (const sub of this.subscribers.get(scope) ?? []) {
      if (sub.busy || sub.gone) continue;
      const next = this.nextUnseen(scope, sub.offered);
      if (!next) continue;
      sub.offered.add(next.u);
      sub.busy = true;
      if (next.e) next.e.takerUsed = true;
      void sub
        .sink(next.u.wake)
        .catch(() => false)
        .then((accepted) => {
          sub.busy = false;
          if (accepted) this.forget(next.e, next.u);
          if (!sub.gone) this.pump(scope);
        });
    }
  }

  private nextUnseen(scope: string, offered: WeakSet<Unseen>): { e: Entry | undefined; u: Unseen } | undefined {
    let best: { e: Entry | undefined; u: Unseen } | undefined;
    const older = (u: Unseen): boolean => !best || u.at < best.u.at || (u.at === best.u.at && u.seq < best.u.seq);
    for (const e of this.entries.values()) {
      if (e.scope !== scope) continue;
      for (const u of e.unseen.values()) if (!offered.has(u) && older(u)) best = { e, u };
    }
    for (const u of this.left.get(scope) ?? []) if (!offered.has(u) && older(u)) best = { e: undefined, u };
    return best;
  }

  private leave(e: Entry, closed: string | undefined): void {
    e.left = [...e.unseen.values()];
    if (closed !== undefined) {
      const text = fitted(`[${e.name} · ${closed}]`);
      const seq = ++this.wakeSeq;
      e.left.push({ seq, at: seq, wake: { scope: e.scope, session: e.name, tag: 'terminal:exited', key: this.pushKey(e, undefined), text }, lines: [text], command: undefined });
    }
    this.left.set(e.scope, [...(this.left.get(e.scope) ?? []), ...e.left]);
    e.unseen.clear();
    this.pump(e.scope);
  }

  private forget(e: Entry | undefined, u: Unseen): void {
    if (e && e.unseen.get(u.wake.key) === u) {
      e.unseen.delete(u.wake.key);
      return;
    }
    const left = this.left.get(u.wake.scope);
    if (!left?.includes(u)) return;
    const rest = left.filter((x) => x !== u);
    if (rest.length) this.left.set(u.wake.scope, rest);
    else this.left.delete(u.wake.scope);
  }
}

async function firstMatch(re: RegExp, l: Lines, deadline: number, stopped: () => boolean): Promise<{ match?: Match; to: number; clipped: number }> {
  let clipped = 0;
  for (let i = 0; i < l.lines.length; i++) {
    if (stopped() || mono() >= deadline) return { to: l.from + i, clipped };
    const t = testBounded(re, l.lines[i]!);
    if (t.matched) return { match: { line: l.from + i, text: l.lines[i]!, ...(t.clipped ? { clipped: true as const } : {}) }, to: l.from + i + 1, clipped };
    if (t.clipped) clipped++;
    await turn();
  }
  return { to: l.to, clipped };
}

const RAN_OUT = `before the ${WAIT_MAX_S} s a call may hold ran out`;

/** A close that joined one under way and whose own wait ended first: what that close had sent the shell by then. */
const underwayText = (exit: Closed, wait: string): string =>
  `was still being closed by a close begun earlier when ${wait} ended, ${exit.signal ? `and had been sent ${exit.signal}` : 'and nothing had been sent to it yet'}`;

/** A close whose shell's exit wasn't seen: what it sent the shell. */
const unconfirmedText = (exit: Closed): string =>
  exit.signal ? `was sent ${exit.signal}, and its exit wasn't seen within the grace after it` : "couldn't be sent a signal, and its exit wasn't seen";

const endedLine = (c: Command): string => `Command ${c.id}${c.end?.unfollowed ? '' : ' ended'}: ${endingText(c).join(' · ')}.`;

const endOf = (c: Command): Command[] => (c.end ? [c] : []);

const occurrenceOf = (ev: Exclude<SessionEvent, { kind: 'match' }>): object => (ev.kind === 'ended' ? ev.command : ev.kind === 'waiting' ? ev.front : ev.exit);

const typedText = (c: Command): string => `Command ${c.id} was typed${c.end ? `${c.end.unfollowed ? ':' : ', and ended:'} ${endingText(c).join(' · ')}` : ', and the close ended its shell before it ended'}.`;

const turn = (): Promise<void> => new Promise((r) => setImmediate(r));

const matchedText = (m: Match): string => `Matched ${m.row === undefined ? `at line ${m.line}` : `on the screen, row ${m.row + 1}`}: ${quoted(m.text)}${m.clipped ? ` (${headOnlyText()})` : ''}`;

const CANCELLED: ToolResult = { text: 'The call was cancelled.', structured: { error: 'cancelled' }, isError: true };

const UNKNOWN_AFTER_FAILURE: Record<string, string> = {
  open: 'Whether the session opened is unknown; `list` shows the sessions open.',
  close: 'Whether the shell ended is unknown; `list` shows whether the session is still open.',
  run: 'Whether anything was typed or run is unknown; `look` shows the session as it is.',
  send: 'Whether anything was typed is unknown; `look` shows the session as it is.',
  stop: 'Whether a signal was sent is unknown; `look` shows what is in front.',
  integrate: 'Whether anything was typed is unknown; `look` shows the session as it is.',
};

const capitalized = (s: string): string => `${s[0]?.toUpperCase() ?? ''}${s.slice(1)}`;

function searchEndedText(call: 'send' | 'look', r: { unsearched?: number; clipped?: number }, pushes: boolean, left: { from: number; to: number; rows: number } | undefined): string {
  const clipped = r.clipped ? `; ${headOnlyText(r.clipped)}` : '';
  if (!r.unsearched || !left) {
    if (call === 'send') return `The wait ended before the pattern matched${clipped}.`;
    return `The wait ended first${clipped}.${pushes ? ' The match will be reported to you when it comes.' : ' `look` with the same `match` again waits for it.'}`;
  }
  const n = `${r.unsearched} line${r.unsearched === 1 ? '' : 's'}`;
  const rows = left.rows ? ` The screen's ${left.rows} row${left.rows === 1 ? '' : 's'} it didn't reach are on the screen now.` : '';
  const next = pushes ? ' The match will be reported to you when it comes.' : ` \`read\` with \`match\` and \`lines: [${left.from}, ${left.to}]\` searches them.${rows}`;
  return `The wait ended with ${n} not yet searched, and no match in those it searched${clipped}.${next}`;
}

const reportsText = (n: number): string => `${n} report${n === 1 ? '' : 's'} not yet seen`;

function laterText(until: 'end' | 'input', pushes: boolean, commandRunning: boolean, front: Front): string {
  if (until === 'end') {
    if (!commandRunning) return 'No command is running, so no end will be reported; the status line says what is in front.';
    return pushes ? 'The end will be reported to you when it comes.' : '`look` with `until: "end"` again waits for it.';
  }
  if (front.state === 'unknown') return 'Reading the terminal failed, so whether a program waits for input couldn\'t be seen. `look` with `until: "input"` reads it again.';
  if (front.state === 'running' && !front.waitVisible) return "This system can't show a program waiting for input, so none will be reported; `look` again shows what is in front.";
  return pushes ? 'A wait for input will be reported to you when it comes.' : '`look` with `until: "input"` again waits for it.';
}

function ok(text: string, structured: Record<string, unknown>): ToolResult {
  return { text: fitted(text), structured: boundedStrings(structured) };
}

function refused(text: string, structured: Record<string, unknown>): ToolResult {
  return { text: fitted(text), structured: boundedStrings(structured), isError: true };
}

const closedMeanwhile = (e: Entry, happened = '', ended: Command[] = []): ToolResult =>
  refused(`Session ${JSON.stringify(e.name)} was closed while this call waited.${happened ? ` ${happened}` : ''} \`list\` shows the sessions still open.`, { error: 'session_exited', session: e.name, ...(ended.length ? { ended } : {}) });

function integrateHint(argv: string): string {
  const program = path.basename(argv.trim().split(/\s+/)[0] ?? '').replace(/^-/, '');
  if (program === 'ssh') return ' At the prompt of the shell it reached, `integrate` gives that shell statuses.';
  if (program === 'bash' || program === 'zsh' || program === 'fish') return ' At its prompt, `integrate` gives it statuses.';
  return '';
}

function refusalAdvice(front: Front, tool: 'run' | 'integrate' | 'stop'): string {
  switch (front.state) {
    case 'prompt':
      // Read from the screen, the line holds no control character; one in it was sent, and nothing it drew has been seen.
      if (/[\x00-\x1f\x7f]/.test(front.pending ?? '')) return `the keys ${quotedString(front.pending!)} were sent at this prompt and nothing they drew has been seen. They may have left the line editor in a mode, a search or a prefix where typed text isn't plain input, as Esc does in vi mode or C-r does. \`send\` with \`keys: ["C-c"]\` draws a fresh prompt.${front.pending!.includes('\x1b') ? ' In bash\'s vi mode, a C-c sent within half a second of Esc only shows `^C` and draws no prompt; `send` with `keys: ["C-c"]` once that half second has passed draws one.' : ''}`;
      if (/\^C$/.test(front.pending ?? '')) return `${quotedString(front.pending!)} is on the prompt's line and not run. The \`^C\` there is an interrupt the line editor showed without drawing a fresh prompt, as bash's vi mode does for a C-c sent within half a second of Esc. \`send\` with \`keys: ["C-c"]\`, once that half second has passed, draws one.`;
      return `${quotedString(front.pending ?? '')} is on the prompt's line and not run. With a line editor's default keys, \`send\` with \`keys: ["C-e", "C-u"]\` clears the line, or \`keys: ["Enter"]\` runs it. If the prompt or a job drew it, \`keys: ["C-c"]\` draws a fresh prompt.`;
    case 'running':
      if (front.within) return `the shell within ${quoted(front.within.argv)} is running a command. \`look\` with \`until: "end"\` waits for it, \`send\` types into it, \`stop\` types Ctrl-C to it.`;
      if (front.starting) return `the shell is still running its startup files${front.process.shell ? '' : `, now ${quoted(front.process.argv)}`}, and \`run\` works once it has drawn its first prompt. \`look\` shows what it prints, \`send\` types into it.`;
      if (front.process.shell) return 'the shell itself is busy. `look` with `until: "end"` waits for it, `send` types into it. If a command removed the session\'s prompt hooks, `close` it and `open` it again.';
      return `${quoted(front.process.argv)} is running. \`look\` with \`until: "end"\` waits for it, \`send\` types into it, \`stop\` stops it.${integrateHint(front.process.argv)}`;
    case 'unknown':
      return `whether the shell is at its prompt couldn't be seen: reading its terminal failed. \`${tool}\` again, or \`look\`.`;
    case 'waiting': {
      const waits = `${quoted(front.process.argv)} is waiting for input${front.starting ? " in the shell's startup files" : ''}. \`send\` answers it`;
      return front.process.shell ? `${waits}.` : `${waits}, \`stop\` stops it.${integrateHint(front.process.argv)}`;
    }
    case 'exited':
      return 'the shell has exited. `close` this session and `open` another.';
  }
}
