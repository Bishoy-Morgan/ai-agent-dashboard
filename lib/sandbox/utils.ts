"use server";

import { Sandbox } from "@vercel/sandbox";
import { getDesktop, DemoLimitError, NOVNC_PORT } from "./desktop";
import { assertGuardConfigured, signSandbox, verifySandbox, isVipCode } from "@/lib/guard";

export const getDesktopURL = async (id?: string, accessCode?: string) => {
  const vip = isVipCode(accessCode);
  let sandbox: Sandbox | undefined;
  let created = false;

  try {
    // Fail before any VM is started if the demo is not configured.
    assertGuardConfigured();

    sandbox = await getDesktop(id, { allowRecreate: true, vip });
    created = sandbox.sandboxId !== id;

    const baseUrl = sandbox.domain(NOVNC_PORT);
    const streamUrl = `${baseUrl}/vnc.html?autoconnect=true&resize=scale&reconnect=true`;
    return {
      ok: true as const,
      streamUrl,
      id: sandbox.sandboxId,
      token: signSandbox(sandbox.sandboxId, vip),
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error("[desktop] start failed:", msg);

    // Never leave a VM running that the visitor can't use.
    if (sandbox && created) {
      await sandbox.stop().catch(() => {});
    }

    const reason =
      error instanceof DemoLimitError ? null
      : /SANDBOX_SNAPSHOT_ID/i.test(msg) ? "missing-snapshot-id"
      : /DEMO_SECRET is missing/i.test(msg) ? "missing-demo-secret"
      : /DEMO_SECRET is too short/i.test(msg) ? "short-demo-secret"
      : /oidc|unauthori|forbidden|401|403|token/i.test(msg) ? "sandbox-auth"
      : /quota|limit|concurren|429/i.test(msg) ? "sandbox-quota"
      : /timeout|timed out/i.test(msg) ? "timeout"
      : "unknown";

    return {
      ok: false as const,
      error:
        error instanceof DemoLimitError
          ? error.message
          : `Could not start the desktop (${reason}). Please try again.`,
    };
  }
};

export const killDesktop = async (id: string, token: string): Promise<boolean> => {
  if (!verifySandbox(token, id)) return false;
  try {
    const sandbox = await Sandbox.get({ sandboxId: id });
    await sandbox.stop();
    return true;
  } catch (error) {
    console.error("Error killing desktop:", error);
    return false;
  }
};