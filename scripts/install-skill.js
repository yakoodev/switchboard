// Ставит клиентские скрипты в ~/.claude/skills/tg и скилл диспетчера в ~/.claude/skills/tg-dispatcher.
// Первый запуск откладывает старые файлы скилла в ~/.claude/skills/tg/legacy/ (ничего не удаляет).
// Повторный запуск просто обновляет скрипты — запускай после правок в skill/.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKILLS = path.join(os.homedir(), '.claude', 'skills');
const TG = path.join(SKILLS, 'tg');
const LEGACY = path.join(TG, 'legacy');

// Файлы старого скилла, которые больше не нужны в корне (остаются в legacy/ для истории).
// tglib.py, tg-setup.py и tg_transcribe.py не трогаем: setup по-прежнему пишет config.env.
const RETIRE = ['tg-prune.py', 'tg-selftest.py'];

fs.mkdirSync(TG, { recursive: true });
if (!fs.existsSync(LEGACY)) {
  fs.mkdirSync(LEGACY);
  for (const f of fs.readdirSync(TG)) {
    const p = path.join(TG, f);
    if (fs.statSync(p).isFile()) fs.copyFileSync(p, path.join(LEGACY, f));
  }
  console.log(`старый скилл сохранён в ${LEGACY}`);
}
for (const f of RETIRE) {
  const p = path.join(TG, f);
  if (fs.existsSync(p)) fs.unlinkSync(p);
}

// В SKILL.md/README.md путь к домашней папке и к репозиторию — заглушки {HOME} и {SWITCHBOARD}:
// подставляем при установке (в репозитории нет путей конкретного компьютера).
const fill = (text) => text.replace(/\{HOME\}/g, os.homedir()).replace(/\{SWITCHBOARD\}/g, ROOT);
const copy = (from, to) => (/\.md$/i.test(from) ? fs.writeFileSync(to, fill(fs.readFileSync(from, 'utf8'))) : fs.copyFileSync(from, to));
const src = path.join(ROOT, 'skill');
let n = 0;
for (const f of fs.readdirSync(src)) {
  copy(path.join(src, f), path.join(TG, f));
  n++;
}
fs.rmSync(path.join(TG, '__pycache__'), { recursive: true, force: true });
console.log(`скопировано в ${TG}: ${n} файлов`);

const disp = path.join(SKILLS, 'tg-dispatcher');
fs.mkdirSync(disp, { recursive: true });
copy(path.join(ROOT, 'skill-dispatcher', 'SKILL.md'), path.join(disp, 'SKILL.md'));
console.log(`скилл диспетчера: ${disp}`);

// Тот же мост для Codex: скилл в ~/.codex/skills/tg, скрипты общие (из ~/.claude/skills/tg).
const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
if (fs.existsSync(codexHome)) {
  const cx = path.join(codexHome, 'skills', 'tg');
  fs.mkdirSync(cx, { recursive: true });
  copy(path.join(ROOT, 'skill-codex', 'SKILL.md'), path.join(cx, 'SKILL.md'));
  console.log(`скилл для Codex: ${cx}`);
}
