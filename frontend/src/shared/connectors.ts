export interface Connector {
  id: string;
  name: string;
  category: string;
  description: string;
  docsUrl: string;
  auth: 'oauth' | 'oauth-own-google-client';
  status: 'ga' | 'beta';
  url?: string;
  regions?: { id: string; label: string; url: string; default: boolean }[];
}

export function connectorCommands(selection: Connector[], regions: Record<string, string>) {
  const claude: string[] = [], codex: string[] = [];
  for (const entry of selection) {
    const { id } = entry;
    const url = entry.url ?? entry.regions?.find(r => r.id === regions[id])?.url
      ?? entry.regions?.find(r => r.default)?.url;
    // Catalog endpoints only need hostnames and simple paths. Reject shell syntax.
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(id) || !url || !/^https:\/\/[a-z0-9.-]+\/[a-zA-Z0-9._/-]*$/.test(url)) {
      throw new Error('Invalid connector endpoint');
    }
    const client = entry.auth === 'oauth-own-google-client' ? ' --client-id YOUR_CLIENT_ID --client-secret' : '';
    claude.push(`claude mcp add --scope user --transport http${client} ${id} '${url}'`);
    codex.push(`codex mcp add ${id} --url '${url}'`);
  }
  codex.push(...selection.map(({ id }) => 'codex mcp login ' + id));
  return { claude: claude.join('\n'), codex: codex.join('\n') };
}
