// One call to a real program: flow's own turn-end hook, run against a transcript on disk, and, for
// `work.mainIsPushed`, against a real git clone. The rules' cases hand them canned transcripts and
// canned git output; only flow running proves that the transcript the rule finds by the conversation
// id, the turn flow reads from it, and what real git prints, are the ones a real hand-back has.

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";

const PACKAGE = resolve(import.meta.dirname, "..");
const CONVERSATION = "00000000-0000-4000-8000-000000000001";
const { CODEX_HOME: _codexHome, CLAUDE_CONFIG_DIR: _claudeConfigDir, ...cleanEnv } = process.env; // this machine's own agent folders are never read
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

/** Binds the `work` pack in `dir`, and links the package's node_modules so flow can load the config. */
function bindWork(dir: string): void {
  symlinkSync(join(PACKAGE, "node_modules"), join(dir, "node_modules"));
  writeFileSync(
    join(dir, "flow.config.ts"),
    `import { defineConfig, pack } from "@jawache/flow";\nimport { work } from ${JSON.stringify(join(PACKAGE, "packs/work.ts"))};\nexport default defineConfig([pack(work)]);\n`,
  );
}

/** flow's turn-end hook, run in `cwd` with `env` added to the clean one. */
function stopHook(cwd: string, env: Record<string, string>, input: Record<string, unknown> = {}): { status: number | null; output: string } {
  const ran = spawnSync("node", [join(PACKAGE, "node_modules/@jawache/flow/dist/flow.mjs"), "hook", "stop"], {
    cwd,
    encoding: "utf8",
    env: { ...cleanEnv, ...env },
    input: JSON.stringify({ session_id: CONVERSATION, cwd, hook_event_name: "Stop", stop_hook_active: false, ...input }),
  });
  return { status: ran.status, output: ran.stdout + ran.stderr };
}

/** A project whose log ends with a line from the web, and whose conversation's transcript is the one flow's hook is given: a turn that `line` started. */
function handBackAfter(line: string, agent: "claude" | "codex" = "claude"): { status: number | null; output: string } {
  const root = mkdtempSync(join(tmpdir(), "work-turn-end-"));
  roots.push(root);
  const project = join(root, "project");
  mkdirSync(join(project, ".work/t-1"), { recursive: true });
  bindWork(project);
  writeFileSync(
    join(project, ".work/t-1/log.jsonl"),
    [
      { at: "2026-11-25T15:00:00Z", who: "daemon", kind: "event", body: "Session resumed.", session: CONVERSATION },
      { at: "2026-11-25T16:00:00Z", kind: "answer", by: "line" },
    ].map((row) => JSON.stringify(row)).join("\n") + "\n",
  );
  const config = join(root, "agent-home");
  const transcript = agent === "claude" ? join(config, "projects/p", `${CONVERSATION}.jsonl`) : join(config, "sessions/2026/11/26", `rollout-2026-11-26T10-00-00-${CONVERSATION}.jsonl`);
  mkdirSync(dirname(transcript), { recursive: true });
  const rows =
    agent === "claude"
      ? [
          { type: "user", origin: { kind: "human" }, message: { role: "user", content: line } },
          { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Working." }] } },
        ]
      : [
          { type: "session_meta", payload: { id: CONVERSATION } },
          { type: "event_msg", payload: { type: "task_started", turn_attribution: { turn_id: "t1", turn_trigger: "user" } } },
          {
            type: "response_item",
            payload: {
              type: "message",
              role: "user",
              content: [{ type: "input_text", text: line }],
              internal_chat_message_metadata_passthrough: { turn_id: "t1", content_item_metadata: [{ provenance: { type: "user" } }] },
            },
          },
          { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Working." }] } },
        ];
  writeFileSync(transcript, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  spawnSync("git", ["init", "-q", "."], { cwd: project });
  return stopHook(project, { ...(agent === "claude" ? { CLAUDE_CONFIG_DIR: config } : { CODEX_HOME: config }), WORK_SESSION: "o/r#t-1" }, { transcript_path: transcript });
}

it("holds a turn a line from the web started, and hands back one a terminal line started, with the same log", () => {
  const held = handBackAfter("[web card 3] go");
  expect(held.status).toBe(2);
  expect(held.output).toContain("work.webLineGetsACard");
  const handedBack = handBackAfter("Let me ask a question. Does it work?");
  expect(handedBack.status).toBe(0);
  expect(handedBack.output).not.toContain("work.webLineGetsACard");
});

it("holds a turn a line from the web started in a Codex transcript, found under CODEX_HOME", () => {
  const held = handBackAfter("[web card 3] go", "codex");
  expect(held.status).toBe(2);
  expect(held.output).toContain("work.webLineGetsACard");
  expect(handBackAfter("Let me ask a question. Does it work?", "codex").status).toBe(0);
});

it("holds a hand-back in a clone one commit ahead of its origin, and hands one back in a worktree of it", () => {
  const root = mkdtempSync(join(tmpdir(), "work-main-pushed-"));
  roots.push(root);
  const git = (cwd: string, ...args: string[]) => {
    const ran = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd, encoding: "utf8" });
    if (ran.status !== 0) throw new Error(ran.stderr);
  };
  const origin = join(root, "origin.git");
  const clone = join(root, "clone");
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  git(root, "clone", "-q", origin, clone);
  writeFileSync(join(clone, "work.yml"), "base: main\n");
  bindWork(clone);
  git(clone, "add", "work.yml", "flow.config.ts");
  git(clone, "commit", "-q", "-m", "first");
  git(clone, "push", "-q", "origin", "HEAD:main");
  git(clone, "fetch", "-q", "origin");
  git(clone, "commit", "-q", "--allow-empty", "-m", "second");

  const held = stopHook(clone, {});
  expect(held.status).toBe(2);
  expect(held.output).toContain("work.mainIsPushed");
  expect(held.output).toContain("main is 1 commit ahead of origin/main");

  const worktree = join(root, "worktree");
  git(clone, "worktree", "add", "-q", "-b", "issue", worktree);
  symlinkSync(join(PACKAGE, "node_modules"), join(worktree, "node_modules"));
  const handedBack = stopHook(worktree, {});
  expect(handedBack.status).toBe(0);
  expect(handedBack.output).not.toContain("work.mainIsPushed");
});
