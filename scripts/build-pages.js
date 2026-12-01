// Собирает статическую версию для GitHub Pages в docs/.
// На Pages нет бэкенда: приложение само переключается на localStorage.
import { cp, rm, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const docs = join(root, 'docs');

await rm(docs, { recursive: true, force: true });
await cp(join(root, 'public'), docs, { recursive: true });
await writeFile(join(docs, '.nojekyll'), '');

// простая заглушка на случай 404 внутри Pages
await writeFile(
  join(docs, '404.html'),
  await readFile(join(docs, 'index.html'), 'utf8'),
);

console.log('docs/ собрана:', (await import('node:fs')).readdirSync(docs).join(', '));
