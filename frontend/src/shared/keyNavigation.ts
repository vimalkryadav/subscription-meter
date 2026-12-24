// A one-time response belongs to the mounted form. Keep only a request count here,
// never the response. Re-push the route so Back works normally after completion.
let pending = 0;

export async function whileIssuingKey<T>(work: () => Promise<T>): Promise<T> {
  pending++;
  try {
    return await work();
  } finally {
    pending--;
  }
}

export function keepKeysMounted() {
  if (!pending) return false;
  if (location.hash !== '#/keys') history.pushState(null, '', '#/keys');
  return true;
}
