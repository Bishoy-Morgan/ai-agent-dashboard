import "server-only";

import { Sandbox } from "@vercel/sandbox";
import { headers } from "next/headers";
import { resolution } from "./config";
import { takeSandboxSlot, ipFrom } from "@/lib/guard";

export const NOVNC_PORT = 6080;
const DISPLAY_ENV = { DISPLAY: ":99" };

export class DemoLimitError extends Error {}

export type GetDesktopOptions = {
    /**
     * When false (default): if `id` is set but missing or not running, throw. Chat must use the same
     * VM the user sees in VNC, never a silently-created second sandbox.
     * When true: fall through and provision a fresh desktop (first message / New desktop).
     */
    allowRecreate?: boolean;
    /** Invite-link visitors skip the personal sandbox limit. */
    vip?: boolean;
};

// Joined from an array so a formatter can never add indentation inside the script.
const SET_BACKGROUND_PY = [
    "import ctypes",
    "lib = ctypes.cdll.LoadLibrary('libX11.so.6')",
    "d = lib.XOpenDisplay(None)",
    "s = lib.XDefaultScreen(d)",
    "r = lib.XRootWindow(d, s)",
    "lib.XSetWindowBackground(d, r, 0x2D2D2D)",
    "lib.XClearWindow(d, r)",
    "lib.XFlush(d)",
    "lib.XCloseDisplay(d)",
].join("\n");

export const getDesktop = async (id?: string, opts?: GetDesktopOptions) => {
    const allowRecreate = opts?.allowRecreate ?? false;

    if (id) {
        let existing: Sandbox | undefined;
        try {
            existing = await Sandbox.get({ sandboxId: id });
        } catch {
            existing = undefined;
        }
        if (existing?.status === "running") return existing;
        if (!allowRecreate) {
            throw new Error(
            `Desktop is not running or could not be found. Click "New desktop" to reconnect, then retry your chat.`,
            );
        }
    }

    if (!process.env.SANDBOX_SNAPSHOT_ID) {
        throw new Error("SANDBOX_SNAPSHOT_ID is not set");
    }

    const slot = await takeSandboxSlot(ipFrom(await headers()), opts?.vip ?? false);
    if (!slot.ok) throw new DemoLimitError(slot.error);

    let sandbox: Sandbox | undefined;
    try {
        sandbox = await Sandbox.create({
            source: { type: "snapshot", snapshotId: process.env.SANDBOX_SNAPSHOT_ID },
            timeout: 600_000,
            ports: [NOVNC_PORT],
        });

        // Start the desktop environment
        await sandbox.runCommand({
            cmd: "bash",
            args: ["/usr/local/bin/start-desktop.sh"],
            env: { RESOLUTION: `${resolution.x}x${resolution.y}` },
            detached: true,
        });

        // Wait for noVNC to be ready
        await waitForNoVNC(sandbox);

        await sandbox.runCommand({
            cmd: "bash",
            args: ["-c", "mkdir -p ~/Desktop"],
            env: DISPLAY_ENV,
        });

        // Set background color (ctypes.util is missing on AL2023, load libX11 directly)
        await sandbox.runCommand({
            cmd: "python3",
            args: ["-c", SET_BACKGROUND_PY],
            env: DISPLAY_ENV,
        });

        // Launch Chrome so the agent has a browser immediately
        await sandbox.runCommand({
            cmd: "bash",
            args: [
                "-c",
                "google-chrome --test-type --no-sandbox --disable-gpu --no-first-run --disable-dev-shm-usage --start-maximized 'about:blank' &",
            ],
            env: DISPLAY_ENV,
            detached: true,
        });

    return sandbox;
    } catch (error) {
        // A failed start must not count against the visitor, and must not leak a VM.
        await slot.refund();
        await sandbox?.stop().catch(() => {});
        console.error("Error in getDesktop:", error);
        throw error;
    }
};

async function waitForNoVNC(sandbox: Sandbox, maxRetries = 20) {
  for (let i = 0; i < maxRetries; i++) {
    try {
      const result = await sandbox.runCommand({
        cmd: "bash",
        args: [
          "-c",
          `curl -s -o /dev/null -w "%{http_code}" http://localhost:${NOVNC_PORT}`,
        ],
      });
      const statusCode = await result.stdout();
      if (statusCode.trim() === "200") {
        return;
      }
    } catch {
      // noVNC not ready yet
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  console.warn("noVNC health check timed out, proceeding anyway");
}