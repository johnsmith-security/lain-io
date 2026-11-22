// Desktop: MCP plugin tools (lain-server) become Lain's tools, and the router learns their words.
// Synced at start, every minute, and after the plugin manager changes something.
import { LainAi } from '../../modules/lain-ai/src';
import { registerPluginTools, type PluginToolInfo } from '../features/lain/assistant/tools';
import { setPluginTools } from '../features/lain/assistant/router';

type DesktopLain = { pluginTools?: () => Promise<PluginToolInfo[]>; callPluginTool?: (name: string, args: Record<string, unknown>, approved: boolean) => Promise<{ result?: unknown; error?: string }> };

export async function syncPluginTools(): Promise<number> {
  const lain = LainAi as unknown as DesktopLain;
  if (!lain?.pluginTools || !lain.callPluginTool) return 0;
  try {
    const list = await lain.pluginTools();
    registerPluginTools(list, lain.callPluginTool);
    setPluginTools(list.filter((t) => t.permission !== 'off'));
    return list.length;
  } catch {
    return 0;
  }
}

if (typeof window !== 'undefined') {
  setTimeout(() => void syncPluginTools(), 3000);
  setInterval(() => void syncPluginTools(), 60_000);
}
