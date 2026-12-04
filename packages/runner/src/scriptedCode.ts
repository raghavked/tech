/**
 * The scripted model's stand-in for code at the provider (providerCode.ts), so the feature can
 * be shown and tested offline. A goal or a steer of the shape
 *
 *     Run code: print(6 * 7)
 *
 * is answered, when the request offers the provider's sandbox, with one execution and its
 * output. Nothing is run anywhere: the stand-in works out `print(<arithmetic>)` itself and
 * says so for anything else. It is a pure function of the request, as the rest of the
 * scripted model is.
 */
import { hashValue } from "@henosis/kernel";
import type { ModelRequest, ModelResponse } from "./model.js";
import { type ProviderExecution, providerCodeCall } from "./providerCode.js";

/** The code a goal or a steer asks to be run, or null when the words ask for none. */
export function scriptedCodeOf(req: Pick<ModelRequest, "intent">): string | null {
  const said = [
    ...Object.values(req.intent.steers).map((s) => s.text),
    req.intent.goal?.text ?? "",
  ];
  for (const text of said) {
    const m = text.match(/\brun (?:this )?code\s*:\s*(\S[\s\S]*)$/i);
    if (m) return (m[1] as string).trim();
  }
  return null;
}

/** `2 + 3 * (4 - 1)` worked out; null when the text is anything else. */
export function arithmetic(text: string): number | null {
  const src = text.replace(/\s+/g, "");
  if (!src || !/^[0-9+\-*/().]+$/.test(src) || src.length > 200) return null;
  let i = 0;
  const peek = () => src[i];
  const number = (): number | null => {
    const m = src.slice(i).match(/^\d+(?:\.\d+)?/);
    if (!m) return null;
    i += m[0].length;
    return Number(m[0]);
  };
  const factor = (): number | null => {
    if (peek() === "-") {
      i++;
      const v = factor();
      return v === null ? null : -v;
    }
    if (peek() === "(") {
      i++;
      const v = sum();
      if (v === null || peek() !== ")") return null;
      i++;
      return v;
    }
    return number();
  };
  const product = (): number | null => {
    let v = factor();
    while (v !== null && (peek() === "*" || peek() === "/")) {
      const op = src[i++];
      const r = factor();
      if (r === null) return null;
      v = op === "*" ? v * r : v / r;
    }
    return v;
  };
  const sum = (): number | null => {
    let v = product();
    while (v !== null && (peek() === "+" || peek() === "-")) {
      const op = src[i++];
      const r = product();
      if (r === null) return null;
      v = op === "+" ? v + r : v - r;
    }
    return v;
  };
  const v = sum();
  return v !== null && i === src.length && Number.isFinite(v) ? v : null;
}

/** What the stand-in sandbox "prints" for a piece of code. */
export function standInOutput(code: string): { ok: boolean; output: string } {
  const printed = code.match(/^print\((.*)\)$/s);
  const value = printed ? arithmetic(printed[1] as string) : null;
  if (value !== null) return { ok: true, output: String(value) };
  if (/\braise\b|\bexit 1\b/.test(code)) return { ok: false, output: "[exit 1]" };
  return {
    ok: true,
    output: `(stand-in sandbox: nothing was run. The code was ${code.length} characters.)`,
  };
}

/**
 * The scripted answer to a request for code: one execution with its output, and the turn is
 * done. Null when the words ask for no code or the request does not offer the sandbox.
 */
export function scriptedCodeDecision(req: ModelRequest): Omit<ModelResponse, "usage"> | null {
  const code = scriptedCodeOf(req);
  if (code === null) return null;
  if (!req.providerCode)
    return {
      text: "This workspace has not turned on code at the provider, and this server gives its agents no shell, so the code was not run. An admin can turn it on in Settings, Workspace, Network.",
      toolCalls: [],
      done: false,
      stopped: true,
    };
  const mark = `code ${hashValue({ code }).slice(0, 8)}`;
  if (req.history.some((h) => h.includes(mark)))
    return { text: `Done: that code was run already (${mark}).`, toolCalls: [], done: true };
  const ran = standInOutput(code);
  const execution: ProviderExecution = {
    call: providerCodeCall(`t${req.turn}_code`, {
      provider: "stand-in",
      tool: "bash_code_execution",
      code,
      input: {},
      field: "command",
    }),
    result: ran,
  };
  return {
    text: ran.ok
      ? `Done: the code printed ${ran.output.split("\n")[0]} (${mark}).`
      : `The code failed in the sandbox: ${ran.output} (${mark}).`,
    toolCalls: [],
    done: ran.ok,
    executions: [execution],
  };
}
