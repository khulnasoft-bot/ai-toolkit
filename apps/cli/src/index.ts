import { initConfig, loadConfig } from './config';

const USAGE = `aitk — KhulnaSoft AI Toolkit CLI

Usage:
  aitk init [--api-url <url>]           Create .aitk/config.json
  aitk task create --project <id> --repo-id <id> --owner <o> --name <n>
       --base-sha <sha> --objective <text> [--acceptance <text>] [--json]
  aitk task show <task-id> [--json]
  aitk task list --project <id> [--json]
  aitk task cancel <task-id> [--json]
  aitk task artifacts <task-id> [--json]
  aitk task approve <task-id> --by <principal> [--expires <iso>] [--json]
  aitk task request-approval <task-id> [--by <who>] [--expires <iso>] [--json]
  aitk task publish <task-id> [--approval <id>] [--json]
  aitk approvals list [--status <s>] [--task <id>] [--json]
  aitk approvals show <request-id> [--json]
  aitk approvals decide <request-id> --by <principal> [--reject] [--reason <text>] [--expires <iso>] [--json]
  aitk audit --project <id> [--limit <n>] [--json]
  aitk metrics --project <id> [--json]
  aitk recommendations list [--project <id>] [--repo <id>] [--status <s>] [--kind <k>] [--json]
  aitk recommendations decide <id> --by <principal> (--acted|--dismissed) [--reason <text>] [--json]
  aitk memories list --project <id> [--status <s>] [--json]
  aitk memories revalidate <id> --revision <sha> [--json]
  aitk memories retract <id> [--reason <text>] [--json]
  aitk plan create <task-id> [--json]
  aitk plan show <task-id> [--json]
`;

function parseArgs(argv: string[]): {
  flags: Map<string, string>;
  positional: string[];
} {
  const flags = new Map<string, string>();
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags.set(key, next);
        i++;
      } else {
        flags.set(key, 'true');
      }
    } else {
      positional.push(arg);
    }
  }
  return { flags, positional };
}

function out(json: boolean, value: unknown): void {
  if (json) {
    console.log(JSON.stringify(value, null, 2));
  } else if (typeof value === 'string') {
    console.log(value);
  } else {
    console.log(JSON.stringify(value));
  }
}

async function api(
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; data: unknown }> {
  const config = loadConfig();
  const headers: Record<string, string> = {
    'content-type': 'application/json',
  };
  if (config.token) headers.authorization = `Bearer ${config.token}`;
  const res = await fetch(`${config.apiUrl}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as unknown;
  if (!res.ok) {
    const message =
      typeof data === 'object' && data !== null && 'error' in data
        ? String(
            (data as { error: { message?: string } }).error.message ??
              res.statusText,
          )
        : res.statusText;
    throw new Error(`${res.status} ${message}`);
  }
  return { status: res.status, data };
}

interface TaskRepositoryRef {
  repositoryId: string;
  baseSha: string;
  targetBranch?: string;
}

interface ArtifactSummary {
  kind: string;
  content?: string;
}

function requireFlag(flags: Map<string, string>, name: string): string {
  const value = flags.get(name);
  if (!value || value === 'true') {
    throw new Error(`missing required flag --${name}`);
  }
  return value;
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const [command, sub] = argv;
  const rest = argv.slice(
    ['task', 'plan', 'approvals', 'recommendations', 'memories'].includes(
      command ?? '',
    )
      ? 2
      : 1,
  );
  const { flags, positional } = parseArgs(rest);
  const json = flags.has('json');

  if (
    !command ||
    command === '--help' ||
    command === '-h' ||
    command === 'help'
  ) {
    console.log(USAGE);
    return 0;
  }

  if (command === 'init') {
    const path = initConfig(flags.get('api-url'));
    out(json, { created: path });
    return 0;
  }

  if (command === 'task') {
    if (sub === 'create') {
      const { data } = await api('POST', '/v1/tasks', {
        schemaVersion: '1.0',
        projectId: requireFlag(flags, 'project'),
        repository: {
          repositoryId: requireFlag(flags, 'repo-id'),
          provider: flags.get('provider') ?? 'github',
          owner: requireFlag(flags, 'owner'),
          name: requireFlag(flags, 'name'),
          baseSha: requireFlag(flags, 'base-sha'),
        },
        objective: requireFlag(flags, 'objective'),
        acceptanceCriteria: [
          {
            id: 'AC-001',
            description: flags.get('acceptance') ?? 'Objective is satisfied',
            verification: 'manual',
          },
        ],
      });
      out(json, data);
      return 0;
    }
    if (sub === 'show') {
      const id = positional[0];
      if (!id) throw new Error('task id required');
      const { data } = await api('GET', `/v1/tasks/${encodeURIComponent(id)}`);
      out(json, data);
      return 0;
    }
    if (sub === 'list') {
      const projectId = requireFlag(flags, 'project');
      const { data } = await api(
        'GET',
        `/v1/tasks?projectId=${encodeURIComponent(projectId)}`,
      );
      out(json, data);
      return 0;
    }
    if (sub === 'cancel') {
      const id = positional[0];
      if (!id) throw new Error('task id required');
      const { data } = await api(
        'POST',
        `/v1/tasks/${encodeURIComponent(id)}/cancel`,
      );
      out(json, data);
      return 0;
    }
    if (sub === 'artifacts') {
      const id = positional[0];
      if (!id) throw new Error('task id required');
      const { data } = await api(
        'GET',
        `/v1/tasks/${encodeURIComponent(id)}/artifacts`,
      );
      out(json, data);
      return 0;
    }
    if (sub === 'approve') {
      const id = positional[0];
      if (!id) throw new Error('task id required');
      const base = `/v1/tasks/${encodeURIComponent(id)}`;
      // Bind the approval to the exact verified candidate: read the task for
      // repository identity and the artifacts for the candidate tree sha.
      const { data: taskData } = await api('GET', base);
      const task = (taskData as { task: { repository: TaskRepositoryRef } })
        .task;
      const { data: artifactData } = await api('GET', `${base}/artifacts`);
      const artifacts =
        (artifactData as { artifacts: ArtifactSummary[] }).artifacts ?? [];
      const manifest = [...artifacts]
        .reverse()
        .map(a => {
          try {
            return a.kind === 'verification-manifest' && a.content
              ? (JSON.parse(a.content) as {
                  verification?: { status?: string };
                  repository?: { candidateTreeSha?: string };
                })
              : undefined;
          } catch {
            return undefined;
          }
        })
        .find(m => m?.verification?.status === 'verified');
      const candidateTreeSha = manifest?.repository?.candidateTreeSha;
      if (!candidateTreeSha) {
        throw new Error('no verified candidate manifest found for task');
      }
      const { data } = await api('POST', `${base}/approvals`, {
        grantedBy: requireFlag(flags, 'by'),
        candidateTreeSha,
        repositoryId: task.repository.repositoryId,
        baseSha: task.repository.baseSha,
        targetBranch: task.repository.targetBranch,
        expiresAt:
          flags.get('expires') ??
          new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        nonce: flags.get('nonce') ?? crypto.randomUUID(),
      });
      out(json, data);
      return 0;
    }
    if (sub === 'request-approval') {
      const id = positional[0];
      if (!id) throw new Error('task id required');
      const body: Record<string, string> = {};
      const requestedBy = flags.get('by');
      const expires = flags.get('expires');
      if (requestedBy) body.requestedBy = requestedBy;
      if (expires) body.expiresAt = expires;
      const { data } = await api(
        'POST',
        `/v1/tasks/${encodeURIComponent(id)}/approval-requests`,
        Object.keys(body).length ? body : undefined,
      );
      out(json, data);
      return 0;
    }
    if (sub === 'publish') {
      const id = positional[0];
      if (!id) throw new Error('task id required');
      const approvalId = flags.get('approval');
      const { data } = await api(
        'POST',
        `/v1/tasks/${encodeURIComponent(id)}/publish`,
        approvalId ? { approvalId } : {},
      );
      out(json, data);
      return 0;
    }
  }

  if (command === 'approvals') {
    if (sub === 'list') {
      const params = new URLSearchParams();
      if (flags.get('status')) params.set('status', flags.get('status')!);
      if (flags.get('task')) params.set('taskId', flags.get('task')!);
      const qs = params.toString();
      const { data } = await api(
        'GET',
        `/v1/approval-requests${qs ? `?${qs}` : ''}`,
      );
      out(json, data);
      return 0;
    }
    if (sub === 'show') {
      const id = positional[0];
      if (!id) throw new Error('approval request id required');
      const { data } = await api(
        'GET',
        `/v1/approval-requests/${encodeURIComponent(id)}`,
      );
      out(json, data);
      return 0;
    }
    if (sub === 'decide') {
      const id = positional[0];
      if (!id) throw new Error('approval request id required');
      const { data } = await api(
        'POST',
        `/v1/approval-requests/${encodeURIComponent(id)}/decision`,
        {
          decision: flags.has('reject') ? 'rejected' : 'approved',
          decidedBy: requireFlag(flags, 'by'),
          reason: flags.get('reason'),
          expiresAt: flags.get('expires'),
        },
      );
      out(json, data);
      return 0;
    }
    throw new Error(`unknown approvals subcommand: ${sub ?? '(none)'}`);
  }

  if (command === 'audit') {
    const params = new URLSearchParams();
    params.set('projectId', requireFlag(flags, 'project'));
    if (flags.get('limit')) params.set('limit', flags.get('limit')!);
    const { data } = await api('GET', `/v1/audit?${params.toString()}`);
    out(json, data);
    return 0;
  }

  if (command === 'metrics') {
    const projectId = requireFlag(flags, 'project');
    const { data } = await api(
      'GET',
      `/v1/metrics?projectId=${encodeURIComponent(projectId)}`,
    );
    out(json, data);
    return 0;
  }

  if (command === 'recommendations') {
    if (sub === 'list') {
      const params = new URLSearchParams();
      for (const [flag, param] of [
        ['project', 'projectId'],
        ['repo', 'repositoryId'],
        ['status', 'status'],
        ['kind', 'kind'],
      ] as const) {
        if (flags.get(flag)) params.set(param, flags.get(flag)!);
      }
      const qs = params.toString();
      const { data } = await api(
        'GET',
        `/v1/recommendations${qs ? `?${qs}` : ''}`,
      );
      out(json, data);
      return 0;
    }
    if (sub === 'decide') {
      const id = positional[0];
      if (!id) throw new Error('recommendation id required');
      const status = flags.has('acted')
        ? 'acted'
        : flags.has('dismissed')
          ? 'dismissed'
          : undefined;
      if (!status) throw new Error('pass --acted or --dismissed');
      const { data } = await api(
        'POST',
        `/v1/recommendations/${encodeURIComponent(id)}/decision`,
        {
          status,
          decidedBy: requireFlag(flags, 'by'),
          reason: flags.get('reason'),
        },
      );
      out(json, data);
      return 0;
    }
    throw new Error(`unknown recommendations subcommand: ${sub ?? '(none)'}`);
  }

  if (command === 'memories') {
    if (sub === 'list') {
      const params = new URLSearchParams();
      params.set('projectId', requireFlag(flags, 'project'));
      if (flags.get('status')) params.set('status', flags.get('status')!);
      const { data } = await api('GET', `/v1/memories?${params.toString()}`);
      out(json, data);
      return 0;
    }
    const id = positional[0];
    if (!id) throw new Error('memory id required');
    if (sub === 'revalidate') {
      const { data } = await api(
        'POST',
        `/v1/memories/${encodeURIComponent(id)}/revalidate`,
        { revision: requireFlag(flags, 'revision') },
      );
      out(json, data);
      return 0;
    }
    if (sub === 'retract') {
      const { data } = await api(
        'POST',
        `/v1/memories/${encodeURIComponent(id)}/retract`,
        { reason: flags.get('reason') },
      );
      out(json, data);
      return 0;
    }
    throw new Error(`unknown memories subcommand: ${sub ?? '(none)'}`);
  }

  if (command === 'plan') {
    const taskId = positional[0];
    if (!taskId) throw new Error('task id required');
    const path = `/v1/tasks/${encodeURIComponent(taskId)}/plan`;
    if (sub === 'create') {
      const { data } = await api('POST', path);
      out(json, data);
      return 0;
    }
    if (sub === 'show') {
      const { data } = await api('GET', path);
      out(json, data);
      return 0;
    }
  }

  console.error(`unknown command: ${command} ${sub ?? ''}\n`);
  console.error(USAGE);
  return 2;
}

main()
  .then(code => process.exit(code))
  .catch(error => {
    console.error(
      `aitk: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  });
