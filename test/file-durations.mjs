// 测试运行器的 reporter：每个测试文件用了多少秒，一行一个，最慢的在前；切开的文件带上是哪一份（#i/n）。scripts/ci-durations.json 的数字从 CI 日志里的这些行来。
export default async function* fileDurations(events) {
  const files = [], slices = JSON.parse(process.env.CODA_TEST_SLICES || '{}');
  for await (const { type, data } of events) if (type === 'test:summary' && data.file) files.push([data.duration_ms / 1000, data.file]);
  for (const [seconds, file] of files.sort((a, b) => b[0] - a[0])) {
    const path = file.replace(`${process.cwd()}/`, '');
    yield `[文件耗时] ${seconds.toFixed(1)} ${path}${slices[path] ? `#${slices[path]}` : ''}\n`;
  }
}
