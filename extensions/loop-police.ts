import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Config lives next to the extension file: ./extensions/loop-police.json
// Auto-created on first load with defaults; travels with the extension.
const EXT_DIR = dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = join(EXT_DIR, "loop-police.json");

// Setting a detector's key to 0 disables that detector entirely:
//   THINKING_WINDOW=0        → character-level thinking loop off
//   OUTPUT_WINDOW=0          → character-level output loop off
//   SEMANTIC_THRESHOLD=0     → semantic (paragraph) loop off, both streams
//   STAGNATION_WINDOW=0      → cross-turn stagnation off
//   FILE_SCAN_LIMIT=0        → per-file total read ceiling off
//   SEARCH_EXPAND_LIMIT=0    → search expansion spiral off
//   REREAD_WINDOW=0          → redundant re-read window off
//   CONSECUTIVE_LOOP_LIMIT=0 → escalated consecutive-loop message off
//   TOOL_LOOP_BAN=0          → tool call sequence loop off
//   REDERIVE_THRESHOLD=0     → re-derived reasoning guard off
const NUMERIC_DEFAULTS = {
  THINKING_WINDOW: 80,
  OUTPUT_WINDOW: 100,
  MAX_WINDOW: 4000,
  STRIDE: 50,
  PARA_MIN_LEN: 40,
  FINGERPRINT_LEN: 60,
  SEMANTIC_THRESHOLD: 3,
  STAGNATION_WINDOW: 4,
  STAGNATION_THRESHOLD: 0.85,
  FILE_SCAN_LIMIT: 20, // total reads of the same path across ALL line ranges;
  //                      only reads that actually ran count (blocked calls don't)
  SEARCH_EXPAND_LIMIT: 3,
  REREAD_WINDOW: 10, // sliding window of real reads checked for redundancy; 0 = off
  REREAD_RATIO: 0.4, // share of the (full) window that is re-reads of unchanged,
  //                    already-read paths before the read is blocked in place
  CONSECUTIVE_LOOP_LIMIT: 2,
  TOOL_LOOP_BAN: 1, // 0 = detector off;
  //                   1 = block identical call only while repeated back-to-back;
  //                   2 = ban that exact call for the rest of the session
  REDERIVE_THRESHOLD: 0.85, // after any detection, thinking this Jaccard-similar
  //                           to the reasoning that led to it is trimmed from
  //                           context — small models otherwise re-read their own
  //                           stale plan and retry the blocked action (issue #8)
  HOOK_TIMEOUT_MS: 5000, // HOOK_CMD is killed after this many ms
};

// Tool names exempt from the tool call sequence loop detector, comma-separated
// and case-insensitive (e.g. "bash,run_tests"). Exempt calls are never blocked
// or banned, but they ARE still recorded in the history, so they keep breaking
// adjacency for other tools exactly as any different call does.
// Every detection also emits a payload on pi's extension event bus
// ("loop-police:detection") and, when configured, through two optional sinks:
//   HOOK_CMD — external command run per detection with the JSON payload as its
//              last argument, e.g. "node /path/to/hook.mjs". Split on
//              whitespace (no shell), fire-and-forget, killed after
//              HOOK_TIMEOUT_MS. Purely observational: exit code and output are
//              ignored, it can never alter detection or recovery.
//   HOOK_LOG — path to a JSONL file (relative paths resolve against the
//              session cwd); one payload line is appended per detection.
const STRING_DEFAULTS = {
  TOOL_LOOP_EXEMPT: "",
  HOOK_CMD: "",
  HOOK_LOG: "",
};

// Recovery messages injected into the agent when a loop is detected. Edit these
// in loop-police.json to tune the wording per model — some models respond
// better to different phrasing. Placeholders in {braces} are filled at runtime:
//   MSG_CONSECUTIVE_LOOP → {count}
//   MSG_STAGNATION       → {window} {threshold}
//   MSG_FILE_SCAN_LOOP   → {path} {count}
//   MSG_SEARCH_SPIRAL    → {pattern} {paths}
//   MSG_REREAD           → {path} {count} {window}
//   MSG_TOOL_LOOP        → {windowSize}
//   MSG_STUCK            → {count}
// MSG_SUFFIX, when non-empty, is appended (after a blank line) to EVERY
// recovery message — use it to point the model at an advisor, e.g.
// "Consult the advisor extension: run /advisor before continuing."
const MESSAGE_DEFAULTS = {
  MSG_THINKING_LOOP:
    "⚠️ THINKING LOOP DETECTED: Your thinking block was repeating the same phrases verbatim and has been truncated. Re-examine your approach and continue with the task.",
  MSG_SEMANTIC_LOOP:
    "⚠️ SEMANTIC LOOP DETECTED: Your thinking block was cycling through the same reasoning steps repeatedly. The repeated section has been truncated. Step back and try a completely different approach.",
  MSG_OUTPUT_LOOP:
    "⚠️ OUTPUT LOOP DETECTED: Your response text was repeating the same content verbatim and has been truncated. Do NOT re-emit the repeated content — continue from where the response was cut, or wrap up with a concise conclusion.",
  MSG_OUTPUT_SEMANTIC_LOOP:
    "⚠️ OUTPUT SEMANTIC LOOP DETECTED: Your response text was cycling through the same paragraphs repeatedly. The repeated section has been truncated. Do NOT re-emit the repeated content — continue past it or wrap up with a concise conclusion.",
  MSG_CONSECUTIVE_LOOP:
    "⚠️ CONSECUTIVE LOOP ({count}x): You have entered a loop {count} times in a row and loop-police has aborted your output each time. Stop — provide a direct, concise answer or ask for clarification.",
  MSG_STAGNATION:
    "⚠️ REASONING STAGNATION: Your thinking across the last {window} turns has been {threshold}%+ similar — you are not making progress. Stop and try a fundamentally different approach.",
  MSG_FILE_SCAN_LOOP:
    '⚠️ FILE READ CEILING: "{path}" has been read {count} times in total, counting every line range. Paging through it further is not converging — use a targeted search (grep) or what you already read, and move forward.',
  MSG_SEARCH_SPIRAL:
    '⚠️ SEARCH EXPANSION SPIRAL: Pattern "{pattern}" has been searched in {paths} different locations. Broadening the scope further will not help — reconsider what you are looking for.',
  MSG_REREAD:
    '⚠️ REDUNDANT RE-READ: "{path}" was already read this session and has not changed since — its content is in your context. {count} of your last {window} reads were re-reads of files you already have; you are re-reading instead of progressing. This call was blocked. Work from what is already in context, and if you are losing track of progress, write down what you have covered so far and continue with what is left.',
  MSG_TOOL_LOOP:
    "⚠️ TOOL CALL LOOP: The same sequence of {windowSize} tool call(s) is repeating identically and has been blocked — this exact call did NOT run and will keep being blocked if you repeat it. It produced no new result last time and won't now. Change your approach: try a different command, or use what you already learned to move forward.",
  MSG_REDERIVED:
    "⚠️ REDERIVED REASONING: You just re-derived the same reasoning that led to a loop-police detection, so it has been trimmed from your context. Do NOT reconstruct it. Take a DIFFERENT concrete action, or report the blocker to the user and ask how to proceed.",
  MSG_STUCK:
    "⚠️ STUCK ({count}x): You have re-derived the same blocked plan {count} times and it keeps being removed. STOP — do not think about that conclusion again. Report to the user exactly what you were trying to do, why it is blocked, and ask how to proceed.",
  MSG_SUFFIX: "",
};

const DEFAULTS = { ...NUMERIC_DEFAULTS, ...STRING_DEFAULTS, ...MESSAGE_DEFAULTS };

// Public, immutable snapshot used by tests and the local playground. Detection
// logic remains in this file; consumers receive data/functions, never a mirror.
export const LOOP_POLICE_DEFAULTS = Object.freeze({ ...DEFAULTS });

// Stamped into loop-police.json. Files written before 1.5.0 lack it, which is
// how migrateToolLoopBan() recognizes the old TOOL_LOOP_BAN scale; files
// stamped below 3 still use the pre-1.8.0 key names (see RENAMED_KEYS); files
// stamped below 4 still carry the removed same-range file read detector keys
// (see migrateRemovedKeys).
const CONFIG_VERSION = 4;

function validatedConfig(fromFile: Record<string, unknown> | null): Record<string, number | string> {
  if (!fromFile) return {};
  const out: Record<string, number | string> = {};
  for (const [key, fallback] of Object.entries(DEFAULTS)) {
    const value = fromFile[key];
    if (typeof fallback === "string") {
      if (typeof value === "string") out[key] = value;
      continue;
    }
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    if (["STAGNATION_THRESHOLD", "REREAD_RATIO", "REDERIVE_THRESHOLD"].includes(key)) {
      if (value >= 0 && value <= 1) out[key] = value;
      continue;
    }
    if (!Number.isInteger(value) || value < 0) continue;
    if (["MAX_WINDOW", "STRIDE", "PARA_MIN_LEN", "FINGERPRINT_LEN", "HOOK_TIMEOUT_MS"].includes(key) && value === 0)
      continue;
    if (key === "TOOL_LOOP_BAN" && value > 2) continue;
    out[key] = value;
  }
  return out;
}

// 1.8.0 (CONFIG_VERSION 3) renamed the stream-detector keys to conventional
// terms. migrateRenamedKeys() carries customized values over to the new names;
// values left at the old default are dropped so the new defaults apply (that
// is how existing installs pick up the larger MAX_WINDOW).
const RENAMED_KEYS: Record<string, { to: string; oldDefault: number }> = {
  MIN_THINKING_WINDOW: { to: "THINKING_WINDOW", oldDefault: 80 },
  MIN_OUTPUT_WINDOW: { to: "OUTPUT_WINDOW", oldDefault: 100 },
  MAX_THINKING_WINDOW: { to: "MAX_WINDOW", oldDefault: 2000 },
  CHECK_STRIDE: { to: "STRIDE", oldDefault: 50 },
  PARA_FINGERPRINT_LEN: { to: "FINGERPRINT_LEN", oldDefault: 60 },
  PARA_LOOP_THRESHOLD: { to: "SEMANTIC_THRESHOLD", oldDefault: 3 },
};

const cfg: typeof DEFAULTS & Record<string, number | string> = (() => {
  // Read the existing config (null = missing or unreadable/corrupt).
  let fromFile: Record<string, unknown> | null = null;
  try {
    if (existsSync(CONFIG_PATH)) fromFile = JSON.parse(readFileSync(CONFIG_PATH, "utf-8"));
  } catch {
    fromFile = null; // corrupt JSON — leave the file untouched, use defaults
  }
  const merged = { ...DEFAULTS, ...validatedConfig(fromFile) } as typeof DEFAULTS &
    Record<string, number | string>;

  // Pre-1.5.0 configs used a shifted TOOL_LOOP_BAN scale (0 = temporary,
  // 1 = permanent); 1.5.0 inserted 0 = off below it. Bump the stored value by
  // one so the old behavior is preserved, then stamp the file so this runs
  // exactly once.
  const migratedBan = migrateToolLoopBan(fromFile);
  if (migratedBan !== null) merged.TOOL_LOOP_BAN = migratedBan;

  // Pre-1.8.0 configs used the old stream-detector key names. Carry customized
  // values to the new keys, then drop the old keys so they are not written back.
  Object.assign(merged, migrateRenamedKeys(fromFile));
  for (const oldKey of Object.keys(RENAMED_KEYS)) delete (merged as any)[oldKey];

  // CONFIG_VERSION 4 removed the same-range file read detector (the tool call
  // sequence detector blocks identical re-reads in place, cheaper). Drop its
  // keys; keys that still exist in DEFAULTS are reset so the new default applies.
  for (const k of migrateRemovedKeys(fromFile)) {
    if (k in DEFAULTS) (merged as any)[k] = (DEFAULTS as any)[k];
    else delete (merged as any)[k];
  }

  const stampNeeded = fromFile !== null && fromFile.CONFIG_VERSION !== CONFIG_VERSION;
  merged.CONFIG_VERSION = CONFIG_VERSION;

  // Write the file when it is absent, or backfill it when an upgrade added new
  // keys the on-disk file is missing — so users can discover and edit them.
  // Never overwrite a file that failed to parse (fromFile === null && exists).
  const fileExists = existsSync(CONFIG_PATH);
  const backfillNeeded =
    fromFile !== null && Object.keys(DEFAULTS).some((k) => !(k in fromFile));
  if (!fileExists || backfillNeeded || stampNeeded) {
    try {
      writeFileSync(CONFIG_PATH, JSON.stringify(merged, null, 2) + "\n", "utf-8");
    } catch {
      // If we can't write (e.g. permissions), just use defaults in memory
    }
  }
  return merged;
})();

export default function (pi: ExtensionAPI) {
  let streamAborted = false;
  let cleanStreamPrefix: string | null = null;
  let lastCheckedLen = 0;
  let lastCheckedOutputLen = 0;
  let lastThinkingContentIndex: number | null = null;
  let lastOutputContentIndex: number | null = null;
  let loopStream: "thinking" | "output" = "thinking";
  let loopKind: "character" | "semantic" = "character";
  let loopContentIndex: number | null = null;
  let thinkingSem = newSemanticState();
  let outputSem = newSemanticState();
  let toolHistory: string[] = [];
  let bannedCalls = new Set<string>();
  let thinkingHistory: string[] = [];
  let taintedThinking = new Set<string>();
  let fileReadTotals = new Map<string, number>(); // path → reads that actually ran, all ranges
  let searchPatternPaths = new Map<string, Set<string>>();
  let rereadSeen = new Set<string>(); // paths read this session, minus those written/edited since
  let rereadWindow: boolean[] = []; // last REREAD_WINDOW real reads: true = redundant
  // Re-derived reasoning guard (issue #8). Armed when any detector fires; the
  // next clean assistant message's thinking is then compared against the
  // reasoning that led to the detection (lastThinking) and trimmed from
  // context when it is essentially the same plan re-derived.
  let loopArmed = false;
  let rederiveStreak = 0;
  let lastThinking = "";
  let consecutiveLoopCount = 0;
  let turnIndex = 0;
  let hookWarned = false;
  let logWarned = false;

  // Per-stream detector state: stride checkpoints + incremental semantic scan.
  // Reset whenever a new assistant message (or a new block) starts streaming.
  function resetStreamState() {
    lastCheckedLen = 0;
    lastCheckedOutputLen = 0;
    lastThinkingContentIndex = null;
    lastOutputContentIndex = null;
    thinkingSem = newSemanticState();
    outputSem = newSemanticState();
  }

  function reset() {
    streamAborted = false;
    cleanStreamPrefix = null;
    resetStreamState();
    loopStream = "thinking";
    loopKind = "character";
    loopContentIndex = null;
    toolHistory = [];
    bannedCalls = new Set();
    thinkingHistory = [];
    taintedThinking = new Set();
    fileReadTotals = new Map();
    searchPatternPaths = new Map();
    rereadSeen = new Set();
    rereadWindow = [];
    loopArmed = false;
    rederiveStreak = 0;
    lastThinking = "";
    consecutiveLoopCount = 0;
    hookWarned = false;
    logWarned = false;
  }

  // Fan a detection out to the three observer channels: the extension event
  // bus (always), HOOK_CMD, and HOOK_LOG (each only when configured). None of
  // them can block or alter detection/recovery — the hook process is
  // fire-and-forget and failures surface as a single notify per session.
  function emitDetection(ctx: ExtensionContext, event: string, details: Record<string, unknown>) {
    const payload = buildDetectionPayload(event, details, {
      model: ctx.model
        ? { id: ctx.model.id, name: ctx.model.name, provider: ctx.model.provider }
        : null,
      sessionId: ctx.sessionManager.getSessionId(),
      sessionFile: ctx.sessionManager.getSessionFile() ?? null,
      cwd: ctx.cwd,
      turnIndex,
      consecutiveLoops: consecutiveLoopCount,
    });

    pi.events.emit("loop-police:detection", payload);

    const hook = splitHookCmd(String(cfg.HOOK_CMD ?? ""));
    if (hook) {
      const timeout = Number(cfg.HOOK_TIMEOUT_MS) > 0 ? Number(cfg.HOOK_TIMEOUT_MS) : 5000;
      pi.exec(hook.command, [...hook.args, JSON.stringify(payload)], { timeout })
        .then((r) => {
          if (r.code !== 0 && !hookWarned) {
            hookWarned = true;
            ctx.ui.notify(
              `loop-police: HOOK_CMD exited ${r.code}${r.killed ? " (killed on timeout)" : ""}`,
              "warning"
            );
          }
        })
        .catch((err) => {
          if (!hookWarned) {
            hookWarned = true;
            ctx.ui.notify(`loop-police: HOOK_CMD failed — ${err}`, "warning");
          }
        });
    }

    const log = String(cfg.HOOK_LOG ?? "").trim();
    if (log) {
      try {
        appendFileSync(
          isAbsolute(log) ? log : resolve(ctx.cwd, log),
          JSON.stringify(payload) + "\n",
          "utf-8"
        );
      } catch (err) {
        if (!logWarned) {
          logWarned = true;
          ctx.ui.notify(`loop-police: cannot write HOOK_LOG — ${err}`, "warning");
        }
      }
    }
  }

  pi.on("agent_start", reset);

  pi.on("turn_start", (event) => {
    turnIndex = event.turnIndex;
    resetStreamState();
    streamAborted = false;
    cleanStreamPrefix = null;
    loopStream = "thinking";
    loopKind = "character";
    loopContentIndex = null;
    // NOTE: consecutiveLoopCount is intentionally NOT reset here. Recovery
    // turns fire turn_start, so resetting would defeat cross-turn escalation.
    // It is cleared on a clean (non-aborted) turn in message_end instead.
    // toolHistory / bannedCalls also persist across turns (reset on agent_start).
  });

  // Only aborts here; message_end decides which recovery message to send
  // (escalated vs. normal) so a single turn is triggered, not two.
  function abortStream(cleanPrefix: string, contentIndex: number | null, ctx: { abort(): void }) {
    streamAborted = true;
    cleanStreamPrefix = cleanPrefix;
    loopContentIndex = contentIndex;
    consecutiveLoopCount++;
    ctx.abort();
  }

  pi.on("message_update", (event, ctx) => {
    if (streamAborted || event.message.role !== "assistant") return;
    const semanticOn = cfg.SEMANTIC_THRESHOLD > 0;

    // Thinking stream: character-level + semantic
    if (cfg.THINKING_WINDOW > 0 || semanticOn) {
      const contentIndex = "contentIndex" in event.assistantMessageEvent
        ? event.assistantMessageEvent.contentIndex
        : null;
      const thinking = extractThinkingAt(event.message, contentIndex);
      if (thinking) {
        if (contentIndex !== lastThinkingContentIndex) {
          lastThinkingContentIndex = contentIndex;
          lastCheckedLen = 0;
          thinkingSem = newSemanticState();
        }
        // Shrinking text means a new thinking block started streaming (next
        // message in the same turn) — restart this stream's detector state.
        if (thinking.length < lastCheckedLen) {
          lastCheckedLen = 0;
          thinkingSem = newSemanticState();
        }
        if (thinking.length >= lastCheckedLen + cfg.STRIDE) {
          lastCheckedLen = thinking.length;
          let kind: "character" | "semantic" = "character";
          let repeat =
            cfg.THINKING_WINDOW > 0 ? detectRepeatingSuffix(thinking, cfg.THINKING_WINDOW) : null;
          if (!repeat && semanticOn) {
            repeat = detectSemanticLoop(thinking, thinkingSem);
            if (repeat) kind = "semantic";
          }
          if (repeat) {
            loopStream = "thinking";
            loopKind = kind;
            return abortStream(repeat.cleanPrefix, contentIndex, ctx);
          }
        }
      }
    }

    // Output stream: the same two detectors on the visible response (the last
    // text block streams too — a phrase or paragraph repeating in the answer).
    if (cfg.OUTPUT_WINDOW > 0 || semanticOn) {
      const contentIndex = "contentIndex" in event.assistantMessageEvent
        ? event.assistantMessageEvent.contentIndex
        : null;
      const output = extractTextAt(event.message, contentIndex);
      if (output) {
        if (contentIndex !== lastOutputContentIndex) {
          lastOutputContentIndex = contentIndex;
          lastCheckedOutputLen = 0;
          outputSem = newSemanticState();
        }
        if (output.length < lastCheckedOutputLen) {
          lastCheckedOutputLen = 0;
          outputSem = newSemanticState();
        }
        if (output.length >= lastCheckedOutputLen + cfg.STRIDE) {
          lastCheckedOutputLen = output.length;
          let kind: "character" | "semantic" = "character";
          let repeat =
            cfg.OUTPUT_WINDOW > 0 ? detectRepeatingSuffix(output, cfg.OUTPUT_WINDOW) : null;
          if (!repeat && semanticOn) {
            repeat = detectSemanticLoop(output, outputSem);
            if (repeat) kind = "semantic";
          }
          if (repeat) {
            loopStream = "output";
            loopKind = kind;
            abortStream(repeat.cleanPrefix, contentIndex, ctx);
          }
        }
      }
    }
  });

  pi.on("message_end", (event, ctx) => {
    if (event.message.role !== "assistant") return;

    if (streamAborted) {
      const prefix = cleanStreamPrefix ?? "";
      const contentIndex = loopContentIndex;
      streamAborted = false;
      cleanStreamPrefix = null;
      loopContentIndex = null;
      resetStreamState();

      const label =
        loopStream === "output"
          ? loopKind === "semantic"
            ? "[SEMANTIC OUTPUT LOOP — truncated by loop-police]"
            : "[OUTPUT LOOP — truncated by loop-police]"
          : loopKind === "semantic"
            ? "[SEMANTIC LOOP — truncated by loop-police]"
            : "[THINKING LOOP — truncated by loop-police]";
      const escalated =
        cfg.CONSECUTIVE_LOOP_LIMIT > 0 && consecutiveLoopCount >= cfg.CONSECUTIVE_LOOP_LIMIT;
      const advice = escalated
        ? fmt(cfg.MSG_CONSECUTIVE_LOOP, { count: consecutiveLoopCount })
        : loopStream === "output"
            ? String(loopKind === "semantic" ? cfg.MSG_OUTPUT_SEMANTIC_LOOP : cfg.MSG_OUTPUT_LOOP)
            : String(loopKind === "semantic" ? cfg.MSG_SEMANTIC_LOOP : cfg.MSG_THINKING_LOOP);

      const cleaned =
        loopStream === "output"
          ? replaceTextAt(event.message, contentIndex, `${prefix}\n\n${label}`)
          : sanitizeThinkingAt(event.message, contentIndex, label);
      emitDetection(
        ctx,
        loopStream === "output"
          ? loopKind === "semantic"
            ? "output_semantic_loop"
            : "output_loop"
          : loopKind === "semantic"
            ? "semantic_loop"
            : "thinking_loop",
        { stream: loopStream, kind: loopKind, escalated }
      );
      // Arm the re-derive guard: the recovery turn is exactly where a small
      // model re-derives the reasoning that was just cut. Compare against what
      // survived — the clean prefix for thinking loops, the intact thinking
      // block for output loops.
      loopArmed = true;
      if (loopStream === "thinking") {
        const original = extractThinkingAt(event.message, contentIndex);
        if (original) taintedThinking.add(original);
      }
      const survivor = loopStream === "thinking" ? prefix : extractThinking(event.message);
      if (survivor) lastThinking = survivor;
      // Defer the recovery message to agent_settled. Sending it now would
      // steer it into the still-streaming (aborting) run's steering queue,
      // and the agent loop's abort path returns without draining that queue
      // — the session would go idle with the advice stranded and no recovery
      // turn ever starting. During agent_settled, pi defers triggerTurn
      // sends to _deferredSettledActions and starts the run afterwards.
      // One-shot: the next settle after this message_end is this run's.
      const recovery = { customType: "loop-police", content: withSuffix(advice), display: true };
      const unsubSettled = pi.on("agent_settled", () => {
        unsubSettled();
        pi.sendMessage(recovery, { triggerTurn: true });
      });
      return { message: cleaned };
    }

    const thinking = extractThinking(event.message);

    // Re-derived reasoning guard (issue #8): a detection just fired and this is
    // the model's next message. Blocking a call (or truncating a stream) leaves
    // the reasoning that produced it in context, so small models re-read their
    // own stale plan, reach the same conclusion, and retry the same thing.
    // If this message's thinking is essentially that reasoning again, excise it
    // here — message_end is the only hook where returning {message} rewrites
    // history — and tell the model not to reconstruct it. Stays armed after a
    // trim so a renewed re-derivation escalates ({count}x) instead of cycling.
    if (loopArmed) {
      loopArmed = false;
      if (
        cfg.REDERIVE_THRESHOLD > 0 &&
        thinking &&
        lastThinking &&
        jaccard(lastThinking, thinking) >= cfg.REDERIVE_THRESHOLD
      ) {
        rederiveStreak++;
        loopArmed = true;
        resetStreamState();
        const advice =
          rederiveStreak >= 2
            ? fmt(cfg.MSG_STUCK, { count: rederiveStreak })
            : String(cfg.MSG_REDERIVED);
        emitDetection(ctx, "rederived_reasoning", { streak: rederiveStreak });
        pi.sendMessage(
          { customType: "loop-police", content: withSuffix(advice), display: true },
          { triggerTurn: true }
        );
        return {
          message: sanitizeThinkingAt(
            event.message,
            findLastThinkingIndex(event.message),
            "[REDERIVED REASONING — trimmed by loop-police: this conclusion was already reached and led to a detected loop. Do not reconstruct it.]"
          ),
        };
      }
      rederiveStreak = 0; // genuinely different reasoning — the model pivoted
    }

    // Clean message — restart the per-stream detector state so the next
    // assistant message in this turn starts fresh (lengths reset to zero), and
    // clear the consecutive-loop escalation counter: the model is progressing.
    resetStreamState();
    consecutiveLoopCount = 0;
    if (thinking) lastThinking = thinking;

    // Cross-turn stagnation: only run on clean (non-aborted) turns
    if (cfg.STAGNATION_WINDOW <= 0) return;
    if (thinking) {
      thinkingHistory.push(thinking);
      if (thinkingHistory.length > cfg.STAGNATION_WINDOW) thinkingHistory.shift();

      if (thinkingHistory.length >= cfg.STAGNATION_WINDOW) {
        const stagnant = thinkingHistory.every(
          (t, i) => i === 0 || jaccard(thinkingHistory[i - 1], t) >= cfg.STAGNATION_THRESHOLD
        );
        if (stagnant) {
          for (const t of thinkingHistory) taintedThinking.add(t);
          thinkingHistory = [];
          loopArmed = true; // lastThinking (this message) was set above
          emitDetection(ctx, "stagnation", {
            window: cfg.STAGNATION_WINDOW,
            threshold: cfg.STAGNATION_THRESHOLD,
          });
          pi.sendMessage(
            {
              customType: "loop-police",
              content: withSuffix(
                fmt(cfg.MSG_STAGNATION, {
                  window: cfg.STAGNATION_WINDOW,
                  threshold: Math.round(cfg.STAGNATION_THRESHOLD * 100),
                })
              ),
              display: true,
            },
            { triggerTurn: true }
          );
          return {
            message: sanitizeThinkingAt(
              event.message,
              findLastThinkingIndex(event.message),
              "[REASONING STAGNATION — repeated reasoning removed by loop-police.]"
            ),
          };
        }
      }
    }
  });

  // Keep persisted transcripts available for postmortems, but never replay
  // reasoning already identified as a doom loop into a future model request.
  pi.on("context", (event) => ({
    messages: event.messages.map((message: any) => sanitizeTaintedThinking(message, taintedThinking)),
  }));

  pi.on("tool_call", (event, ctx) => {
    // Tool call sequence loop — checked before the read/search counters below,
    // so a call it blocks never counts as a read or a search: a blocked call
    // never ran. The repeated call is blocked *in place* and the warning handed
    // back as the tool result, so the model must pivot within the same turn.
    // No new turn, and other (different) tools are left available.
    const hash = hashToolCall(event.toolName, event.input);
    // Exempt tools (TOOL_LOOP_EXEMPT) are never checked or blocked, but their
    // calls still enter the history (at the bottom of this handler) so they
    // break adjacency for other tools exactly as any different call does.
    if (cfg.TOOL_LOOP_BAN > 0 && !isExemptTool(event.toolName, cfg.TOOL_LOOP_EXEMPT)) {
      // Permanent-ban mode (TOOL_LOOP_BAN=2): once a call has looped, that
      // exact call stays blocked for the rest of the session, no matter what.
      if (cfg.TOOL_LOOP_BAN >= 2 && bannedCalls.has(hash)) {
        ctx.ui.notify(`⚠️ TOOL LOOP: identical call blocked (banned)`, "warning");
        loopArmed = true;
        emitDetection(ctx, "tool_loop", { toolName: event.toolName, windowSize: 1, banned: true });
        return { block: true, reason: withSuffix(fmt(cfg.MSG_TOOL_LOOP, { windowSize: 1 })) };
      }
      const windowSize = detectSequenceRepeat([...toolHistory, hash]);
      if (windowSize > 0) {
        if (cfg.TOOL_LOOP_BAN >= 2) bannedCalls.add(hash);
        ctx.ui.notify(`⚠️ TOOL LOOP: ${windowSize}-call sequence repeating — blocked`, "warning");
        loopArmed = true;
        emitDetection(ctx, "tool_loop", {
          toolName: event.toolName,
          windowSize,
          banned: cfg.TOOL_LOOP_BAN >= 2,
        });
        // Do NOT record the blocked call: toolHistory stays at the looping state
        // so a renewed identical attempt trips the detector again in place. The
        // moment the model does something different, adjacency breaks and the
        // call is allowed again (safe for build/test/lint re-runs).
        return { block: true, reason: withSuffix(fmt(cfg.MSG_TOOL_LOOP, { windowSize })) };
      }
    }

    // File read ceiling. Identical re-reads (adjacent, or inside a repeating
    // call pattern) are the sequence detector's case above; this is the
    // per-path complement, catching the model that keeps coming back to one
    // file with ever-different offsets instead of searching it. Only reads
    // that actually ran are counted — calls blocked above never reached the
    // file — so the legitimate reference pattern (read → edit something else
    // → re-read) spends the budget one real read at a time, and {count} is
    // always the number of reads that truly happened.
    if (isReadTool(event.toolName)) {
      const path = getInputPath(event.input);
      if (path) {
        const total = fileReadTotals.get(path) ?? 0;
        if (cfg.FILE_SCAN_LIMIT > 0 && total >= cfg.FILE_SCAN_LIMIT) {
          ctx.ui.notify(`⚠️ FILE READ CEILING: "${path}" read ${total}x total — blocked`, "warning");
          loopArmed = true;
          emitDetection(ctx, "file_scan_loop", { toolName: event.toolName, path, count: total });
          return {
            block: true,
            reason: withSuffix(fmt(cfg.MSG_FILE_SCAN_LOOP, { path, count: total })),
          };
        }

        // Redundant re-read window: the audit failure mode neither counter
        // above can see — re-reads of already-read files interleaved with
        // fresh reads, so no per-path total climbs and no identical call
        // sequence forms; the model has lost track of what it already read.
        // A read is redundant when its path was read before this session AND
        // has not been written/edited since (see the invalidation below).
        // Blocked in place like the sequence detector — the recovery message
        // is the tool result, no new turn — and the window resets on a firing
        // so blocks never chain back-to-back.
        if (cfg.REREAD_WINDOW > 0) {
          const res = checkReread(rereadWindow, rereadSeen.has(path), cfg.REREAD_WINDOW, cfg.REREAD_RATIO);
          if (res.fired) {
            rereadWindow = [];
            ctx.ui.notify(
              `⚠️ REDUNDANT RE-READ: "${path}" — ${res.count}/${cfg.REREAD_WINDOW} recent reads were repeats — blocked`,
              "warning"
            );
            loopArmed = true;
            emitDetection(ctx, "redundant_reread", {
              toolName: event.toolName,
              path,
              count: res.count,
              window: cfg.REREAD_WINDOW,
            });
            return {
              block: true,
              reason: withSuffix(fmt(cfg.MSG_REREAD, { path, count: res.count, window: cfg.REREAD_WINDOW })),
            };
          }
          rereadWindow = res.window;
        }

        // The read is allowed and will actually run — only now does it enter
        // either counter, so calls blocked above never count anywhere.
        if (cfg.FILE_SCAN_LIMIT > 0) fileReadTotals.set(path, total + 1);
        if (cfg.REREAD_WINDOW > 0) rereadSeen.add(path);
      }
    }

    // A write or edit on a path invalidates its redundant-read record: the
    // next read brings genuinely new content, so read → edit → re-read counts
    // as fresh. Calls blocked by the sequence detector never reach this line.
    if (cfg.REREAD_WINDOW > 0 && isWriteTool(event.toolName)) {
      const path = getInputPath(event.input);
      if (path) rereadSeen.delete(path);
    }

    // Search expansion spiral
    if (cfg.SEARCH_EXPAND_LIMIT > 0 && isSearchTool(event.toolName)) {
      const pattern = getSearchPattern(event.input);
      if (pattern) {
        const searchPath = getInputPath(event.input) ?? "*";
        const paths = searchPatternPaths.get(pattern) ?? new Set<string>();
        const nextSize = paths.has(searchPath) ? paths.size : paths.size + 1;
        if (nextSize >= cfg.SEARCH_EXPAND_LIMIT) {
          ctx.ui.notify(`⚠️ SEARCH SPIRAL: "${pattern}" across ${nextSize} paths — blocked`, "warning");
          loopArmed = true;
          emitDetection(ctx, "search_spiral", {
            toolName: event.toolName,
            pattern,
            paths: nextSize,
          });
          return {
            block: true,
            reason: withSuffix(fmt(cfg.MSG_SEARCH_SPIRAL, { pattern, paths: nextSize })),
          };
        }
        paths.add(searchPath);
        searchPatternPaths.set(pattern, paths);
      }
    }

    // Record the allowed call in the sequence history (exempt tools included,
    // so they keep breaking adjacency). Blocked calls never reach this line.
    if (cfg.TOOL_LOOP_BAN > 0) toolHistory.push(hash);
  });

  pi.registerCommand("loop-police", {
    description: "Show status; /loop-police reset; /loop-police set KEY=VAL [KEY=VAL ...]; /loop-police save",
    handler: (args, ctx) => {
      const trimmed = args?.trim() ?? "";

      if (trimmed === "reset") {
        reset();
        ctx.ui.notify("Loop Police: state reset", "info");
        return;
      }

      if (trimmed === "save") {
        try {
          writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + "\n", "utf-8");
          ctx.ui.notify(`Loop Police: saved ${CONFIG_PATH}`, "info");
        } catch (e) {
          ctx.ui.notify(`Loop Police: could not save: ${e}`, "error");
        }
        return;
      }

      if (trimmed.startsWith("set ")) {
        const results = parseConfigAssignments(trimmed.slice(4))
          .map((pair) => setConfigValue(cfg, pair));
        ctx.ui.notify(`Loop Police: ${results.join(", ")} (session only; /loop-police save to persist)`, "info");
        return;
      }

      ctx.ui.notify(
        [
          "Loop Police status",
          `  stream aborted:      ${streamAborted}`,
          `  tool history:        ${toolHistory.length} calls`,
          `  banned calls:        ${bannedCalls.size}`,
          `  stagnation history:  ${thinkingHistory.length}/${cfg.STAGNATION_WINDOW} turns`,
          `  re-derive guard:     ${loopArmed ? "armed" : "idle"} (streak ${rederiveStreak})`,
          `  file reads tracked:  ${fileReadTotals.size} paths`,
          `  reread window:       ${rereadWindow.filter(Boolean).length}/${rereadWindow.length} redundant (window ${cfg.REREAD_WINDOW})`,
          `  search patterns:     ${searchPatternPaths.size} patterns`,
          `  consecutive loops:   ${consecutiveLoopCount}/${cfg.CONSECUTIVE_LOOP_LIMIT}`,
          "",
          "  config (set KEY=VAL to change; save to persist):",
          ...Object.keys(NUMERIC_DEFAULTS).map((k) => `    ${k}=${cfg[k]}`),
          ...Object.keys(STRING_DEFAULTS).map((k) => `    ${k}="${cfg[k]}"`),
          "",
          "  messages (edit loop-police.json to customize):",
          ...Object.keys(MESSAGE_DEFAULTS).map((k) => `    ${k}`),
        ].join("\n"),
        "info"
      );
    },
  });

  pi.registerMessageRenderer("loop-police", (message, _opts, theme) =>
    new Text(theme.fg("warning", String(message.content)), 0, 0)
  );
}

// helpers

// Fill {placeholder} tokens in a message template. Unknown tokens are left as-is
// so a typo in a user-edited template is visible rather than silently dropped.
function fmt(template: string | number, vars: Record<string, string | number>): string {
  return String(template).replace(/\{(\w+)\}/g, (whole, key) =>
    key in vars ? String(vars[key]) : whole
  );
}

// Append MSG_SUFFIX (if configured) to a recovery message. Every detector's
// message passes through here, so one JSON key adds advisor instructions to
// all of them without rewriting each MSG_* template.
function withSuffix(msg: string): string {
  const suffix = String(cfg.MSG_SUFFIX ?? "").trim();
  return suffix ? `${msg}\n\n${suffix}` : msg;
}

// Parse and apply a single "KEY=VAL" assignment against `target`, mutating it
// on success. Returns a human-readable status string for the notification.
// Rejects unknown keys and non-finite values (e.g. "3px", "", "abc") so a bad
// input never silently writes NaN into a threshold and disables a detector.
// Message templates (MSG_*) are rejected here by design — they are edited in
// loop-police.json, not via /loop-police set. Non-message string keys
// (TOOL_LOOP_EXEMPT) are assigned verbatim.
function setConfigValue(target: Record<string, number | string>, pair: string): string {
  const eq = pair.indexOf("=");
  if (eq <= 0) return `unknown: ${pair}`;
  const key = pair.slice(0, eq);
  const val = pair.slice(eq + 1);
  if (!(key in target)) return `unknown: ${key}`;
  if (key.startsWith("MSG_")) return `not settable: ${key} (edit loop-police.json)`;
  if (typeof target[key] === "string") {
    target[key] = val;
    return `${key}="${val}"`;
  }
  const num = Number(val);
  if (val === "" || !Number.isFinite(num) || validatedConfig({ [key]: num })[key] === undefined)
    return `invalid: ${key}=${val}`;
  target[key] = num;
  return `${key}=${num}`;
}

// Parse KEY=value assignments while allowing whitespace inside string values.
// A value ends only when the next KEY= assignment begins; matching quotes are
// removed. This makes `HOOK_CMD=node /path/hook.mjs` work as documented.
function parseConfigAssignments(input: string): string[] {
  const matches = [...input.matchAll(/(?:^|\s)([A-Z][A-Z0-9_]*)=/g)];
  return matches.map((match, i) => {
    const key = match[1];
    const start = (match.index ?? 0) + match[0].length;
    const end = i + 1 < matches.length ? matches[i + 1].index! : input.length;
    let value = input.slice(start, end).trim();
    if (value.length >= 2 && ((value[0] === '"' && value.at(-1) === '"') || (value[0] === "'" && value.at(-1) === "'")))
      value = value.slice(1, -1);
    return `${key}=${value}`;
  });
}

// Returns the TOOL_LOOP_BAN value translated to the ≥1.5.0 scale, or null when
// no migration applies. Only files without a CONFIG_VERSION stamp (written
// before 1.5.0) are migrated, and only the two values the old scale had:
// old 0 (temporary) → 1, old 1 (permanent) → 2.
function migrateToolLoopBan(fromFile: Record<string, unknown> | null): number | null {
  if (!fromFile || fromFile.CONFIG_VERSION !== undefined) return null;
  const old = fromFile.TOOL_LOOP_BAN;
  if (old !== 0 && old !== 1) return null;
  return old + 1;
}

// Returns the { newKey: value } assignments produced by renaming pre-1.8.0
// config keys. Applies only to files not yet stamped with CONFIG_VERSION 3.
// Only customized values (different from the old default) are carried over,
// and never over an explicit new-name entry already present in the file.
function migrateRenamedKeys(fromFile: Record<string, unknown> | null): Record<string, number> {
  const out: Record<string, number> = {};
  if (!fromFile || (typeof fromFile.CONFIG_VERSION === "number" && fromFile.CONFIG_VERSION >= 3))
    return out;
  for (const [oldKey, { to, oldDefault }] of Object.entries(RENAMED_KEYS)) {
    const val = fromFile[oldKey];
    if (typeof val === "number" && val !== oldDefault && !(to in fromFile)) out[to] = val;
  }
  return out;
}

// Returns the config keys to drop when upgrading to CONFIG_VERSION 4, which
// removed the same-range file read detector (FILE_READ_LIMIT /
// MSG_FILE_READ_LOOP — identical re-reads are the sequence detector's case).
// A FILE_SCAN_LIMIT still at the old default (15) is dropped too, so the new
// default applies; a customized value survives.
function migrateRemovedKeys(fromFile: Record<string, unknown> | null): string[] {
  if (!fromFile || (typeof fromFile.CONFIG_VERSION === "number" && fromFile.CONFIG_VERSION >= 4))
    return [];
  const out = ["FILE_READ_LIMIT", "MSG_FILE_READ_LOOP"];
  if (fromFile.FILE_SCAN_LIMIT === 15) out.push("FILE_SCAN_LIMIT");
  return out;
}

function jaccard(a: string, b: string): number {
  const setA = new Set(a.toLowerCase().split(/\s+/).filter(Boolean));
  const setB = new Set(b.toLowerCase().split(/\s+/).filter(Boolean));
  let inter = 0;
  for (const w of setA) if (setB.has(w)) inter++;
  const union = setA.size + setB.size - inter;
  return union === 0 ? 1 : inter / union;
}

// True when `name` appears in the comma-separated TOOL_LOOP_EXEMPT list
// (case-insensitive, entries trimmed). An empty list exempts nothing.
function isExemptTool(name: string, exemptCfg: string | number): boolean {
  const list = String(exemptCfg ?? "");
  if (!list.trim()) return false;
  const target = name.toLowerCase();
  return list.split(",").some((t) => t.trim().toLowerCase() === target);
}

function isReadTool(name: string): boolean {
  return /\bread|view|cat\b/i.test(name);
}

// Write-shaped tools (write_file, edit, str_replace_editor, create_file, …)
// invalidate the redundant re-read record for their path.
function isWriteTool(name: string): boolean {
  return /write|edit|create/i.test(name);
}

function isSearchTool(name: string): boolean {
  return /grep|search|find|glob|\brg\b/i.test(name);
}

function getInputPath(input: unknown): string | null {
  if (typeof input !== "object" || !input) return null;
  const inp = input as any;
  return inp.path ?? inp.file_path ?? inp.filename ?? inp.file ?? inp.directory ?? inp.dir ?? null;
}

function getSearchPattern(input: unknown): string | null {
  if (typeof input !== "object" || !input) return null;
  const inp = input as any;
  return inp.pattern ?? inp.query ?? inp.regex ?? inp.search ?? inp.term ?? null;
}

function findLastThinkingIndex(message: any): number | null {
  if (!Array.isArray(message?.content)) return null;
  for (let i = message.content.length - 1; i >= 0; i--)
    if (message.content[i]?.type === "thinking") return i;
  return null;
}

function extractThinkingAt(message: any, index: number | null): string | null {
  if (index === null || !Array.isArray(message?.content)) return null;
  const block = message.content[index];
  return block?.type === "thinking" && typeof block.thinking === "string" ? block.thinking : null;
}

function extractThinking(message: any): string | null {
  if (!Array.isArray(message?.content)) return null;
  for (let i = message.content.length - 1; i >= 0; i--) {
    const block = message.content[i];
    if (block.type === "thinking" && typeof block.thinking === "string")
      return block.thinking;
  }
  return null;
}

function extractTextAt(message: any, index: number | null): string | null {
  if (index === null || !Array.isArray(message?.content)) return null;
  const block = message.content[index];
  return block?.type === "text" && typeof block.text === "string" ? block.text : null;
}

// Output text helpers target the LAST text block: streaming always appends to
// the newest block, so that is the one that can be looping.
function extractText(message: any): string | null {
  if (!Array.isArray(message?.content)) return null;
  for (let i = message.content.length - 1; i >= 0; i--) {
    const block = message.content[i];
    if (block.type === "text" && typeof block.text === "string") return block.text;
  }
  return null;
}

function replaceText(message: any, newText: string): any {
  if (!Array.isArray(message?.content)) return message;
  let lastIdx = -1;
  for (let i = 0; i < message.content.length; i++) {
    if (message.content[i].type === "text") lastIdx = i;
  }
  if (lastIdx === -1) return message;
  const content = message.content.map((block: any, i: number) =>
    i === lastIdx ? { ...block, text: newText } : block
  );
  return { ...message, content };
}

function replaceTextAt(message: any, index: number | null, newText: string): any {
  if (index === null || !Array.isArray(message?.content) || message.content[index]?.type !== "text")
    return replaceText(message, newText);
  return {
    ...message,
    content: message.content.map((block: any, i: number) => i === index ? { ...block, text: newText } : block),
  };
}

// Never keep a provider signature attached to modified reasoning. Some
// providers replay the opaque signed payload (restoring the doom loop), while
// others reject a signature whose text no longer matches. Replace the entire
// contaminated block with an ordinary minimal text marker.
function sanitizeThinkingAt(message: any, index: number | null, marker: string): any {
  if (index === null || !Array.isArray(message?.content) || message.content[index]?.type !== "thinking")
    return message;
  return {
    ...message,
    content: message.content.map((block: any, i: number) => i === index ? { type: "text", text: marker } : block),
  };
}

function sanitizeTaintedThinking(message: any, tainted: Set<string>): any {
  if (!Array.isArray(message?.content) || tainted.size === 0) return message;
  let changed = false;
  const content = message.content.map((block: any) => {
    if (block?.type !== "thinking" || !tainted.has(block.thinking)) return block;
    changed = true;
    return { type: "text", text: "[DOOM LOOP REASONING — removed from model context by loop-police.]" };
  });
  return changed ? { ...message, content } : message;
}

// Incremental scan state for detectSemanticLoop: fingerprint counts of the
// paragraphs already processed, the absolute offset where the next unprocessed
// paragraph starts, and whether that offset sits inside a ``` code fence.
type SemanticState = { counts: Map<string, number>; scanned: number; inFence: boolean };

function newSemanticState(): SemanticState {
  return { counts: new Map(), scanned: 0, inFence: false };
}

// Semantic loop: paragraphs (blank-line separated) are fingerprinted by their
// first FINGERPRINT_LEN chars; a fingerprint seen SEMANTIC_THRESHOLD times
// means the model is cycling through the same content even when wording
// drifts after the fingerprint or other text sits between repeats. A leading
// ordered-list counter is normalized so monotonically increasing labels such
// as `23.`, `28.`, `33.` cannot disguise otherwise repeated reasoning.
// Paragraphs inside (or containing) ``` code fences are skipped — repeated
// code structure is legitimate, especially in output text.
// With `state` the scan is incremental across stream checkpoints: paragraphs
// closed by a blank line are counted once and never re-scanned; the trailing,
// still-streaming paragraph is re-checked every call but never committed.
export function detectSemanticLoop(
  text: string,
  state?: SemanticState,
  config: Record<string, number | string> = cfg
): { cleanPrefix: string } | null {
  const s = state ?? newSemanticState();
  // Provider text may use LF or CRLF; spaces on an otherwise blank line still
  // delimit paragraphs and must not collapse the whole stream into one block.
  const delim = /\r?\n[ \t]*\r?\n(?:[ \t]*\r?\n)*/g;
  delim.lastIndex = s.scanned;
  let pos = s.scanned;
  let inFence = s.inFence;
  for (;;) {
    const m = delim.exec(text);
    const end = m ? m.index : text.length;
    const para = text.slice(pos, end);
    const fenceMarks = (para.match(/```/g) ?? []).length;
    if (!inFence && fenceMarks === 0) {
      const trimmed = para.trim();
      if (trimmed.length >= Number(config.PARA_MIN_LEN)) {
        // Preserve the list syntax while discarding only its changing ordinal;
        // numbered and unnumbered prose therefore remain separate fingerprints.
        const fingerprintText = trimmed.replace(/^\d+([.)])\s+/, "#$1 ");
        const key = fingerprintText.slice(0, Number(config.FINGERPRINT_LEN));
        const count = (s.counts.get(key) ?? 0) + 1;
        if (count >= Number(config.SEMANTIC_THRESHOLD)) return { cleanPrefix: text.slice(0, pos) };
        if (m) s.counts.set(key, count);
      }
    }
    if (!m) return null;
    if (fenceMarks % 2 === 1) inFence = !inFence;
    pos = delim.lastIndex;
    s.scanned = pos;
    s.inFence = inFence;
  }
}

// Z-array: z[i] = length of the longest common prefix of s and s.slice(i).
function zArray(s: string): Int32Array {
  const n = s.length;
  const z = new Int32Array(n);
  if (n === 0) return z;
  z[0] = n;
  for (let i = 1, l = 0, r = 0; i < n; i++) {
    if (i < r) z[i] = Math.min(r - i, z[i - l]);
    while (i + z[i] < n && s.charCodeAt(z[i]) === s.charCodeAt(i + z[i])) z[i]++;
    if (i + z[i] > r) {
      l = i;
      r = i + z[i];
    }
  }
  return z;
}

// Character-level loop: the text ends in two adjacent identical copies of a
// block of minWindow..MAX_WINDOW chars. Computed as a Z-array over the
// reversed tail — z[w] >= w means the last w chars equal the w chars right
// before them — one O(tail) pass instead of the old O(MAX_WINDOW²) scan, and
// it still finds the smallest repeating block. Only the last 2×MAX_WINDOW
// chars are examined, so MAX_WINDOW caps the size of the repeating block.
// minWindow is THINKING_WINDOW for thinking, OUTPUT_WINDOW for output text.
export function detectRepeatingSuffix(
  text: string,
  minWindow: number,
  config: Record<string, number | string> = cfg
): { cleanPrefix: string } | null {
  const n = text.length;
  const maxW = Math.min(Number(config.MAX_WINDOW), Math.floor(n / 2));
  if (minWindow <= 0 || maxW < minWindow) return null;
  const tail = text.slice(Math.max(0, n - 2 * maxW));
  const z = zArray(tail.split("").reverse().join(""));
  for (let w = minWindow; w <= maxW; w++) {
    if (z[w] >= w) return { cleanPrefix: text.slice(0, n - w) };
  }
  return null;
}

export type StreamAnalysis = {
  kind: "thinking" | "output";
  detector: "character" | "semantic" | null;
  detectedAt: number | null;
  cleanPrefix: string;
  truncated: string;
  notGenerated: string;
  checkpoints: number;
  config: Record<string, number | string>;
};

// Deterministic replay for tests/playground. It feeds progressively longer
// prefixes at STRIDE boundaries, matching the extension's incremental checks,
// and reports the exact context boundary created by an abort.
export function analyzeStream(
  text: string,
  kind: "thinking" | "output",
  overrides: Record<string, number | string> = {}
): StreamAnalysis {
  const config = { ...DEFAULTS, ...validatedConfig(overrides) };
  const minWindow = Number(kind === "thinking" ? config.THINKING_WINDOW : config.OUTPUT_WINDOW);
  const semanticOn = Number(config.SEMANTIC_THRESHOLD) > 0;
  const stride = Number(config.STRIDE);
  let semantic = newSemanticState();
  let checkpoints = 0;

  for (let at = stride; at <= text.length; at += stride) {
    const prefix = text.slice(0, at);
    if (prefix.length < minWindow * 2 && !semanticOn) continue;
    checkpoints++;
    const character = minWindow > 0 ? detectRepeatingSuffix(prefix, minWindow, config) : null;
    const semanticHit = !character && semanticOn ? detectSemanticLoop(prefix, semantic, config) : null;
    const hit = character ?? semanticHit;
    if (hit) return {
      kind,
      detector: character ? "character" : "semantic",
      detectedAt: at,
      cleanPrefix: hit.cleanPrefix,
      truncated: prefix.slice(hit.cleanPrefix.length),
      notGenerated: text.slice(at),
      checkpoints,
      config,
    };
  }

  return { kind, detector: null, detectedAt: null, cleanPrefix: text, truncated: "", notGenerated: "", checkpoints, config };
}

function detectSequenceRepeat(history: string[]): number {
  const n = history.length;
  for (let w = 1; w <= Math.floor(n / 2); w++) {
    const tail = history.slice(n - w);
    const prev = history.slice(n - w * 2, n - w);
    if (prev.length === w && tail.every((v, i) => v === prev[i])) return w;
  }
  return 0;
}

// Redundant re-read window: slide this read's redundancy flag into the window
// and decide whether the ratio trips. Fires only on a full window with at
// least one redundant read (so a zero ratio cannot fire on all-new reads).
// The returned window includes this read; the caller discards it and resets
// to empty when the detector fires (a blocked read never ran).
function checkReread(
  window: boolean[],
  redundant: boolean,
  size: number,
  ratio: number
): { window: boolean[]; fired: boolean; count: number } {
  const next = [...window, redundant];
  if (next.length > size) next.shift();
  const count = next.filter(Boolean).length;
  const fired = next.length >= size && count > 0 && count / next.length >= ratio;
  return { window: next, fired, count };
}

// Splits HOOK_CMD on whitespace into executable + fixed args, so interpreters
// work everywhere ("node /path/hook.mjs", "python C:\\hooks\\loop.py"). The
// command runs without a shell, which also means paths containing spaces are
// not supported. Returns null when the config is blank (hook disabled).
function splitHookCmd(cmd: string): { command: string; args: string[] } | null {
  const parts = cmd.trim().split(/\s+/).filter(Boolean);
  return parts.length === 0 ? null : { command: parts[0], args: parts.slice(1) };
}

// The payload delivered to every observer channel. This shape is public API
// (external hooks and other extensions parse it) — fields must not be renamed.
function buildDetectionPayload(
  event: string,
  details: Record<string, unknown>,
  info: {
    model: { id: string; name: string; provider: string } | null;
    sessionId: string;
    sessionFile: string | null;
    cwd: string;
    turnIndex: number;
    consecutiveLoops: number;
  }
) {
  return { event, timestamp: new Date().toISOString(), ...info, details };
}

function hashToolCall(toolName: string, input: unknown): string {
  return `${toolName}:${stableStringify(input)}`;
}

function stableStringify(val: unknown): string {
  if (val === null || typeof val !== "object") return JSON.stringify(val);
  if (Array.isArray(val)) return `[${val.map(stableStringify).join(",")}]`;
  const keys = Object.keys(val as object).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify((val as any)[k])}`).join(",")}}`;
}
