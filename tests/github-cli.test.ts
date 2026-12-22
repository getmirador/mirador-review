import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitHubCliProblemOn, GitHubNotAnswering, runGh } from "../host/review/github.ts";
import { fakeProgram } from "./fake-program.ts";

const root = mkdtempSync(join(tmpdir(), "mirador-gh-"));
const withGh = join(root, "with-gh");
const withoutGh = join(root, "without-gh");
mkdirSync(withGh);
mkdirSync(withoutGh);
fakeProgram(withGh, "gh", `process.exit(process.argv.slice(2).join(" ") === "auth status --hostname ghe.example.com" ? 0 : 1);`);

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("runGh", () => {
  const hanging = join(root, "hanging");
  mkdirSync(hanging);
  fakeProgram(hanging, "gh", `await Bun.sleep(60_000);`);
  const answering = join(root, "answering");
  mkdirSync(answering);
  fakeProgram(answering, "gh", `process.argv[2] === "fails" ? (console.error("HTTP 422"), process.exit(1)) : console.log(JSON.stringify({ asked: process.argv.slice(2), body: await Bun.stdin.text() }));`);

  test("stops waiting for a GitHub that doesn't answer", async () => {
    const asked = runGh(["api"], undefined, { searchPath: hanging, timeoutMs: 200 });
    await expect(asked).rejects.toBeInstanceOf(GitHubNotAnswering);
    await expect(asked).rejects.toThrow("GitHub didn't answer within 0.2 seconds.");
  });

  test.skipIf(process.platform === "win32")("doesn't wait for a program gh left holding its output", async () => {
    const leaving = join(root, "leaving");
    mkdirSync(leaving);
    fakeProgram(leaving, "gh", `Bun.spawn(["sleep", "3"], { stdout: "inherit", stderr: "inherit" }); await Bun.sleep(60_000);`);
    const askedAt = Date.now();
    await expect(runGh(["api"], undefined, { searchPath: leaving, timeoutMs: 200 })).rejects.toBeInstanceOf(GitHubNotAnswering);
    expect(Date.now() - askedAt).toBeLessThan(2000);
  });

  test("gives what gh printed, or what it failed with", async () => {
    expect(await runGh(["api"], { a: 1 }, { searchPath: answering })).toEqual({ asked: ["api", "--input", "-"], body: '{"a":1}' });
    await expect(runGh(["fails"], undefined, { searchPath: answering })).rejects.toThrow("HTTP 422");
  });
});

describe("gitHubCliProblemOn", () => {
  test("finds no problem when gh is logged in to the pull request's host", async () => {
    expect(await gitHubCliProblemOn("ghe.example.com", withGh)).toBeNull();
  });

  test("says gh is logged out when it has no account it can use on that host", async () => {
    expect(await gitHubCliProblemOn("github.com", withGh)).toBe("logged-out");
  });

  test("says gh is missing when it is nowhere on the search path", async () => {
    expect(await gitHubCliProblemOn("ghe.example.com", withoutGh)).toBe("missing");
  });
});
