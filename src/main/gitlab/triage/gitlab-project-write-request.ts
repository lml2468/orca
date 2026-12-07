export function gitLabTriageRequest(
  project: { instanceUrl: string; token: string },
  path: string,
  signal: AbortSignal,
  write: { method: 'POST' | 'PUT'; body: object }
): Promise<Response> {
  return fetch(`${project.instanceUrl}/api/${path}`, {
    method: write.method,
    headers: {
      'PRIVATE-TOKEN': project.token,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(write.body),
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)])
  })
}
