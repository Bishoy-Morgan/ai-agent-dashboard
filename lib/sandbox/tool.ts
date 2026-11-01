import type { Sandbox } from "@vercel/sandbox";
import { getDesktop } from "./desktop";
import { resolution } from "./config";

// Re-exported so existing imports from "@/lib/sandbox/tool" keep working.
export { resolution };

const DISPLAY_ENV = { DISPLAY: ":99" };
const BASH_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_CHARS = 10_000;
const MAX_TYPE_CHARS = 2_000;

const wait = async (seconds: number) => {
  await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
};

const keyMap: Record<string, string> = {
  Return: "Return",
  enter: "Return",
  tab: "Tab",
  space: "space",
  backspace: "BackSpace",
  delete: "Delete",
  escape: "Escape",
  up: "Up",
  down: "Down",
  left: "Left",
  right: "Right",
  home: "Home",
  end: "End",
  pageup: "Prior",
  pagedown: "Next",
  f1: "F1",
  f2: "F2",
  f3: "F3",
  f4: "F4",
  f5: "F5",
  f6: "F6",
  f7: "F7",
  f8: "F8",
  f9: "F9",
  f10: "F10",
  f11: "F11",
  f12: "F12",
  shift: "Shift_L",
  control: "Control_L",
  ctrl: "Control_L",
  alt: "Alt_L",
  super: "Super_L",
  meta: "Super_L",
};

function mapKey(key: string): string {
  if (key.includes("+")) {
    return key
      .split("+")
      .map((part) => keyMap[part.toLowerCase()] || part)
      .join("+");
  }
  return keyMap[key.toLowerCase()] || keyMap[key] || key;
}

// Validates a model-supplied coordinate and keeps it on screen.
function point(c?: number[]): [number, number] {
  if (!c || c.length < 2 || !c.every((n) => Number.isFinite(n))) {
    throw new Error("A valid [x, y] coordinate is required");
  }
  const clamp = (v: number, max: number) => Math.min(Math.max(Math.round(v), 0), max - 1);
  return [clamp(c[0], resolution.x), clamp(c[1], resolution.y)];
}

function clip(s: string) {
  return s.length > MAX_OUTPUT_CHARS
    ? `${s.slice(0, MAX_OUTPUT_CHARS)}\n...[output truncated, ${s.length - MAX_OUTPUT_CHARS} more characters]`
    : s;
}

// Runs a command and throws if it fails, so the agent sees a real error
// (marked is_error by the route) instead of a false success.
async function run(sandbox: Sandbox, cmd: string, args: string[]) {
  const result = await sandbox.runCommand({ cmd, args, env: DISPLAY_ENV });
  if (result.exitCode !== 0) {
    const err = (await result.stderr()).trim().slice(0, 300);
    throw new Error(`${cmd} failed (exit ${result.exitCode})${err ? `: ${err}` : ""}`);
  }
  return result;
}

// ---------------------------------------------------------------------------
// computerExecute: called directly by route.ts
// Returns { type: "image", data: base64 } for screenshots
// Returns { type: "text", text: string } for all other actions
// ---------------------------------------------------------------------------
export const computerExecute =
  (sandboxId: string) =>
  async ({
    action,
    coordinate,
    text,
    duration,
    scroll_amount,
    scroll_direction,
    start_coordinate,
  }: {
    action: string;
    coordinate?: number[];
    text?: string;
    duration?: number;
    scroll_amount?: number;
    scroll_direction?: string;
    start_coordinate?: number[];
  }): Promise<{ type: "image"; data: string } | { type: "text"; text: string }> => {
    const sandbox = await getDesktop(sandboxId);

    switch (action) {
      case "screenshot": {
        await run(sandbox, "import", ["-window", "root", "/tmp/screenshot.png"]);
        const buffer = await sandbox.readFileToBuffer({ path: "/tmp/screenshot.png" });
        if (!buffer) throw new Error("Failed to read screenshot");
        return { type: "image", data: buffer.toString("base64") };
      }
      case "wait": {
        if (!duration) throw new Error("Duration required for wait action");
        const actualDuration = Math.min(duration, 2);
        await wait(actualDuration);
        return { type: "text", text: `Waited for ${actualDuration} seconds` };
      }
      case "left_click": {
        const [x, y] = point(coordinate);
        await run(sandbox, "xdotool", ["mousemove", "--sync", String(x), String(y), "click", "1"]);
        return { type: "text", text: `Left clicked at ${x}, ${y}` };
      }
      case "double_click": {
        const [x, y] = point(coordinate);
        await run(sandbox, "xdotool", [
          "mousemove", "--sync", String(x), String(y),
          "click", "--repeat", "2", "1",
        ]);
        return { type: "text", text: `Double clicked at ${x}, ${y}` };
      }
      case "triple_click": {
        const [x, y] = point(coordinate);
        await run(sandbox, "xdotool", [
          "mousemove", "--sync", String(x), String(y),
          "click", "--repeat", "3", "1",
        ]);
        return { type: "text", text: `Triple clicked at ${x}, ${y}` };
      }
      case "right_click": {
        const [x, y] = point(coordinate);
        await run(sandbox, "xdotool", ["mousemove", "--sync", String(x), String(y), "click", "3"]);
        return { type: "text", text: `Right clicked at ${x}, ${y}` };
      }
      case "middle_click": {
        const [x, y] = point(coordinate);
        await run(sandbox, "xdotool", ["mousemove", "--sync", String(x), String(y), "click", "2"]);
        return { type: "text", text: `Middle clicked at ${x}, ${y}` };
      }
      case "mouse_move": {
        const [x, y] = point(coordinate);
        await run(sandbox, "xdotool", ["mousemove", "--sync", String(x), String(y)]);
        return { type: "text", text: `Moved mouse to ${x}, ${y}` };
      }
      case "cursor_position": {
        const result = await run(sandbox, "xdotool", ["getmouselocation"]);
        const out = (await result.stdout()).trim();
        const m = out.match(/x:(\d+)\s+y:(\d+)/);
        return { type: "text", text: m ? `X=${m[1]},Y=${m[2]}` : out };
      }
      case "type": {
        if (!text) throw new Error("Text required for type action");
        if (text.length > MAX_TYPE_CHARS) throw new Error(`Text too long (max ${MAX_TYPE_CHARS} characters)`);
        // "--" keeps text that starts with "-" from being read as an option
        await run(sandbox, "xdotool", ["type", "--clearmodifiers", "--", text]);
        return { type: "text", text: `Typed: ${text}` };
      }
      case "key": {
        if (!text) throw new Error("Key required for key action");
        await run(sandbox, "xdotool", ["key", mapKey(text)]);
        return { type: "text", text: `Pressed key: ${text}` };
      }
      case "scroll": {
        if (!scroll_direction) throw new Error("scroll_direction required for scroll");
        if (!scroll_amount) throw new Error("scroll_amount required for scroll");
        const button = scroll_direction === "up" ? "4" : "5";
        const amount = Math.min(Math.max(Math.round(scroll_amount), 1), 50);
        // Move to the target first, if one is given
        if (coordinate) {
          const [x, y] = point(coordinate);
          await run(sandbox, "xdotool", ["mousemove", "--sync", String(x), String(y)]);
        }
        await run(sandbox, "xdotool", ["click", "--repeat", String(amount), button]);
        return { type: "text", text: `Scrolled ${scroll_direction} by ${amount}` };
      }
      case "left_click_drag": {
        const [startX, startY] = point(start_coordinate);
        const [endX, endY] = point(coordinate);
        await run(sandbox, "xdotool", [
          "mousemove", String(startX), String(startY),
          "mousedown", "1",
          "mousemove", "--sync", String(endX), String(endY),
          "mouseup", "1",
        ]);
        return { type: "text", text: `Dragged from ${startX},${startY} to ${endX},${endY}` };
      }
      default:
        throw new Error(`Unsupported action: ${action}`);
    }
  };

// ---------------------------------------------------------------------------
// bashExecute: called directly by route.ts
// Returns stdout, stderr, and the exit code, so failures are never reported as success.
// ---------------------------------------------------------------------------
export const bashExecute =
  (sandboxId: string) =>
  async ({ command }: { command: string }): Promise<string> => {
    const sandbox = await getDesktop(sandboxId);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        sandbox.runCommand({ cmd: "bash", args: ["-c", command], env: DISPLAY_ENV }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`Command timed out after ${BASH_TIMEOUT_MS / 1000}s`)),
            BASH_TIMEOUT_MS,
          );
        }),
      ]);

      const [stdout, stderr] = await Promise.all([result.stdout(), result.stderr()]);
      const parts: string[] = [];
      if (stdout) parts.push(stdout);
      if (stderr) parts.push(`[stderr]\n${stderr}`);
      if (result.exitCode !== 0) parts.push(`[exit code ${result.exitCode}]`);
      return clip(parts.join("\n") || "(no output, exit code 0)");
    } catch (error) {
      return error instanceof Error
        ? `Error executing command: ${error.message}`
        : `Error executing command: ${String(error)}`;
    } finally {
      if (timer) clearTimeout(timer);
    }
  };