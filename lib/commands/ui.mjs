import { spawnSync } from 'node:child_process';
import { loadProjects } from '../config.mjs';
import { createUiServer } from '../ui.mjs';

const openOnMac = (url) => process.platform === 'darwin' && spawnSync('open', [url]);

/**
 * `ag ui [--port N]`: the board in the browser, live, for any captain or none: the same sources
 * as `ag board`, each task rendered, its gates, reviews and commits, and its evidence (videos,
 * screenshots, the HTML report) served from this machine. The portfolio is reread as it changes.
 * Local actions use the same cycle commands; Ctrl+C or SIGTERM stops it at once.
 */
export async function serveUi({ values, home, root, herdr, log, opener = openOnMac }) {
  const port = Number(values['--port'] ?? 4317);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`porta inválida: ${values['--port']}`);
  const server = createUiServer({ projects: () => loadProjects(root, home), home, root, herdr, log });
  await new Promise((resolve, reject) => {
    server.once('error', (error) => reject(error.code === 'EADDRINUSE' ? new Error(`porta ${port} ocupada: ag ui já está aberto? (ou use --port)`) : error));
    server.listen(port, '127.0.0.1', resolve);
  });
  const url = `http://127.0.0.1:${port}`;
  log(`ag ui em ${url} (Ctrl+C encerra)`);
  opener(url);
  await new Promise((resolve) => {
    const stop = () => {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      server.close(resolve);
      // Open pages keep an event stream (and keep-alive sockets): close them or close() never ends.
      server.closeAllConnections();
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  });
  return 0;
}
