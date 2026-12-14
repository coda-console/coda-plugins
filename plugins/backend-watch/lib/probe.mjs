const SOURCE = 'diagnostics/backend@1';
const classify = code => {
  if (['forbidden', 'permission_denied'].includes(code)) return 'denied';
  if (code === 'not_found') return 'unavailable';
  if (['machine_offline', 'offline', 'disconnected', 'network_unreachable'].includes(code)) return 'connection';
  return code === 'timeout' ? 'timeout' : 'unknown';
};

// Discovery and the probe take separate paths. An outer timeout never proves the remote main thread blocked.
// Only a positive response from diagnostics on the target can establish a local backend read timeout.
export async function probe(coda, target, signal) {
  let stage = 'observer';
  const timeout = AbortSignal.timeout(10000);
  const stop = AbortSignal.any([signal, timeout]);
  const work = async () => {
    const entries = await coda.list(SOURCE);
    if (stop.aborted) return;
    const source = entries.find(r => r.owner === target && r.plugin === 'diagnostics');
    if (!source) {
      const machine = await coda.get({ kind: 'coda/machine@1', id: target });
      return { state: machine?.local ? 'observer' : machine?.status?.offline ? 'connection' : 'unavailable' };
    }
    if (source.local) return { state: 'observer' };
    stage = 'remote';
    try {
      const reply = await coda.query({ kind: SOURCE, id: source.id }, 'minutes', {}, { signal: stop, timeout: 8000 });
      return { ...reply, name: source.spec.name };
    } catch (error) {
      if (error.code !== 'peer_offline' || stop.aborted) throw error;
      // The transport also uses peer_offline for a timeout. Only corroborated connection loss gets this label.
      const machine = await coda.get({ kind: 'coda/machine@1', id: target });
      return { state: machine?.status?.offline ? 'connection' : 'unknown' };
    }
  };
  let cancel;
  const deadline = new Promise(resolve => {
    cancel = () => resolve({ state: stage === 'observer' ? 'observer' : 'timeout' });
    if (stop.aborted) cancel(); else stop.addEventListener('abort', cancel, { once: true });
  });
  try {
    const reply = await Promise.race([work(), deadline]);
    return reply ?? { state: 'unknown' };
  } catch (error) {
    return { state: stage === 'observer' ? 'observer' : classify(error.code) };
  } finally { stop.removeEventListener('abort', cancel); }
}
