/**
 * Uso: node windows/check.mjs <versión> <versión anterior>
 * Cada paso se apunta por separado, para que un fallo no esconda los demás. Las capturas van al registro en base64.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { _electron } from 'playwright-core';

const [version, previous] = process.argv.slice(2);
const windows = process.platform === 'win32';
const work = await mkdtemp(join(tmpdir(), 'sqlgrove-'));
const results = [];

// El PSModulePath de PowerShell 7, que es quien lanza los pasos, rompe los módulos de este. Y un proceso que no está
// no es un fallo: solo lo son los errores que paran.
const ps = (script) =>
  execFileSync('powershell', ['-NoProfile', '-Command', `$ErrorActionPreference='Stop'; ${script}; exit 0`], {
    encoding: 'utf8',
    env: Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== 'psmodulepath')),
  }).trim();
async function until(what, check, seconds = 60) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(500)) {
    const value = await check();
    if (value) return value;
  }
  throw new Error(`No ha llegado: ${what}`);
}
function print(name, image) {
  console.log(`::group::captura ${name}`);
  for (const part of image.toString('base64').match(/.{1,4000}/g)) console.log(`IMG ${name} ${part}`);
  console.log('::endgroup::');
}
const shot = async (page, name) => print(name, await page.screenshot({ type: 'jpeg', quality: 60 }));
async function desktop(name) {
  const path = join(work, `${name}.jpg`);
  ps(`Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b=[Windows.Forms.Screen]::PrimaryScreen.Bounds;
    $i=New-Object Drawing.Bitmap $b.Width,$b.Height; [Drawing.Graphics]::FromImage($i).CopyFromScreen(0,0,0,0,$i.Size);
    $i.Save('${path}',[Drawing.Imaging.ImageFormat]::Jpeg)`);
  print(name, await readFile(path));
}
async function step(name, run) {
  const start = Date.now();
  try {
    const detail = await run();
    results.push(true);
    console.log(`OK     ${name}${detail ? `: ${detail}` : ''} (${Math.round((Date.now() - start) / 1000)} s)`);
  } catch (error) {
    results.push(false);
    console.log(`FALLO  ${name}: ${error.stack}`);
    if (windows) await desktop(`fallo-${results.length}`).catch(() => {});
  }
}

async function download(wanted) {
  const name = `SQLGrove-${wanted}-windows-x64-setup.exe`;
  const base = `https://github.com/diaple/sqlgrove-releases/releases/download/v${wanted}`;
  const [file, list] = await Promise.all([fetch(`${base}/${name}`), fetch(`${base}/latest.yml`)]);
  assert(file.ok && list.ok, `GitHub responde ${file.status} y ${list.status}`);
  const bytes = Buffer.from(await file.arrayBuffer());
  const expected = /^sha512: (.+)$/m.exec(await list.text())[1];
  assert.equal(createHash('sha512').update(bytes).digest('base64'), expected, 'suma de latest.yml');
  const path = join(work, name);
  await writeFile(path, bytes);
  return path;
}
/** Lo que Windows enseña en «Aplicaciones instaladas». */
const installed = () =>
  JSON.parse(
    ps(`$a=@(Get-ItemProperty HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\* -ErrorAction SilentlyContinue |
      Where-Object { $_.DisplayName -like 'SQLGrove*' } | Select-Object DisplayName,DisplayVersion,DisplayIcon,QuietUninstallString);
      ConvertTo-Json -InputObject $a -Compress`) || '[]',
  );
const executable = () => installed()[0].DisplayIcon.replace(/,\d+$/, '').replaceAll('"', '');
const windowTitle = () => ps(`(Get-Process SQLGrove -ErrorAction SilentlyContinue | Where-Object MainWindowTitle).MainWindowTitle`);
const closeAll = async () => {
  ps(`Get-Process SQLGrove -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue`);
  await sleep(1500);
};
const run = (file, args = [], options = {}) =>
  new Promise((resolve, reject) => spawn(file, args, { stdio: 'ignore', ...options }).on('error', reject).on('exit', resolve));

// Hace de servidor de licencias, para no registrar esta máquina como una instalación de verdad.
const licenses = createServer((request, response) => {
  request.resume();
  response.setHeader('Content-Type', 'application/json');
  response.end(JSON.stringify({ number: '7F3K-92QD-M4TX', plan: 'free', activatedOn: '2027-01-15' }));
});
await new Promise((resolve) => licenses.listen(0, '127.0.0.1', resolve));

async function open(profile, path) {
  const data = join(work, profile);
  await mkdir(data, { recursive: true });
  if (!existsSync(join(data, 'settings.json'))) await writeFile(join(data, 'settings.json'), JSON.stringify({ language: 'es' }));
  const app = await _electron.launch({
    executablePath: path,
    args: process.getuid?.() === 0 ? ['--no-sandbox'] : [],
    env: { ...process.env, SQLGROVE_USER_DATA: data, SQLGROVE_LICENSE_SERVER: `http://127.0.0.1:${licenses.address().port}` },
    timeout: 90_000,
  });
  const page = await app.firstWindow();
  page.setDefaultTimeout(20_000);
  page.problems = [];
  page.on('pageerror', (error) => page.problems.push(error.message));
  return { app, page };
}
const shut = ({ app }) => Promise.race([app.close(), sleep(10_000)]).catch(() => {});

const PASSWORD = 'Prueba_123';
const PORT = 33099;
async function startMySql() {
  const bin = dirname(
    ps(`(Get-ChildItem 'C:\\Program Files\\MySQL','C:\\mysql*','C:\\tools\\mysql*' -Recurse -Filter mysqld.exe -ErrorAction SilentlyContinue | Select-Object -First 1).FullName`),
  );
  const data = join(work, 'mysql');
  execFileSync(join(bin, 'mysqld.exe'), ['--no-defaults', '--initialize-insecure', `--datadir=${data}`], { stdio: 'ignore' });
  spawn(join(bin, 'mysqld.exe'), ['--no-defaults', `--datadir=${data}`, `--port=${PORT}`, '--bind-address=127.0.0.1', '--mysqlx=OFF'], { stdio: 'ignore' });
  const sql = (text, ...args) =>
    execFileSync(join(bin, 'mysql.exe'), ['--no-defaults', '-h127.0.0.1', `-P${PORT}`, '-uroot', ...args, '-e', text], { encoding: 'utf8', stdio: 'pipe' });
  await until('MySQL', () => {
    try {
      return sql('SELECT VERSION()');
    } catch {
      return false;
    }
  });
  sql(`CREATE DATABASE tienda; CREATE TABLE tienda.articulos (id INT PRIMARY KEY, nombre VARCHAR(40));
    INSERT INTO tienda.articulos VALUES (1,'Camara'),(2,'Tripode'); ALTER USER root@localhost IDENTIFIED BY '${PASSWORD}';`);
  return sql('SELECT VERSION()', `-p${PASSWORD}`).trim().split(/\s+/).pop();
}
/** Abre una consulta desde el árbol y la ejecuta. */
async function query(page, text) {
  const list = page.getByRole('button', { name: 'Bases de datos: Local', exact: true });
  const row = page.locator('.node-row').filter({ has: page.locator('.node-label').getByText('tienda', { exact: true }) }).last();
  // Al volver a abrir, el árbol puede aparecer ya desplegado.
  await row.or(list).first().waitFor();
  await sleep(1500);
  if (!(await row.isVisible())) await list.click();
  await row.hover();
  await row.getByRole('button', { name: 'Opciones de tienda', exact: true }).click();
  await page.locator('.menu:popover-open').getByRole('button', { name: 'Nueva consulta' }).click();
  const tab = page.locator('.query:visible');
  await tab.locator('.editor').click();
  await page.keyboard.insertText(text);
  await tab.getByRole('button', { name: 'Ejecutar todo' }).click();
  return tab;
}

async function use(path) {
  await step('Bienvenida, aceptarla y entrar', async () => {
    const session = await open('nuevo', path);
    const { app, page } = session;
    try {
      const welcome = page.getByRole('dialog', { name: 'Te damos la bienvenida a SQLGrove' });
      await welcome.waitFor();
      await sleep(500);
      await shot(page, 'bienvenida');
      await welcome.getByRole('button', { name: 'Empezar' }).click();
      await welcome.waitFor({ state: 'detached' });
      assert.equal(await app.evaluate(({ app }) => app.getVersion()), version);
      assert.deepEqual(page.problems, []);
    } finally {
      await shut(session);
    }
  });
  await step('MySQL: crear la conexión, consultar y guardar', async () => {
    const server = windows ? await startMySql() : 'externo';
    const session = await open('nuevo', path);
    const { page } = session;
    try {
      await page.getByRole('button', { name: 'Nueva conexión' }).first().click();
      const dialog = page.getByRole('dialog');
      await dialog.getByLabel('Nombre', { exact: true }).fill('Local');
      await dialog.getByLabel('Motor').selectOption('mysql');
      await dialog.getByLabel('Servidor').fill('127.0.0.1');
      await dialog.getByLabel('Puerto').fill(String(PORT));
      await dialog.getByLabel('Usuario', { exact: true }).fill('root');
      await dialog.getByLabel('Contraseña', { exact: true }).fill(PASSWORD);
      await dialog.getByLabel('Cifrado').selectOption('trust');
      await dialog.getByRole('button', { name: 'Probar' }).click();
      await dialog.getByRole('status').filter({ hasText: /MySQL|MariaDB/ }).waitFor();
      await shot(page, 'conexion');
      await dialog.getByRole('button', { name: 'Guardar' }).click();
      await dialog.waitFor({ state: 'detached' });
      const tab = await query(page, 'SELECT * FROM articulos;');
      await tab.getByRole('cell', { name: 'Tripode', exact: true }).waitFor();
      await shot(page, 'consulta');
      assert.deepEqual(page.problems, []);
      return `MySQL ${server}`;
    } finally {
      await shut(session);
    }
  });
  await step('Al volver a abrir sigue la conexión con su contraseña', async () => {
    assert(!(await readFile(join(work, 'nuevo', 'connections.json'), 'utf8')).includes(PASSWORD), 'contraseña sin cifrar');
    const session = await open('nuevo', path);
    try {
      await sleep(2000);
      await shot(session.page, 'reabierta');
      const tab = await query(session.page, 'SELECT COUNT(*) + 40 AS n FROM articulos;');
      await tab.getByRole('cell', { name: '42', exact: true }).waitFor();
    } finally {
      await shut(session);
    }
  });
}

if (!windows) await use(process.env.EXECUTABLE);
else {
  let setup;
  await step('Descargar el instalador y comprobar su suma', async () => {
    setup = await download(version);
    return `firma de Windows: ${ps(`(Get-AuthenticodeSignature '${setup}').Status`)}`;
  });
  await step('Instalar como con doble clic: se abre sola', async () => {
    const code = await Promise.race([run(setup), sleep(180_000, 'sin terminar')]);
    assert.equal(code, 0, `el instalador termina con ${code}`);
    const title = await until('la ventana', windowTitle);
    await sleep(4000);
    await desktop('recien-instalada');
    const [entry] = installed();
    assert.equal(entry.DisplayVersion, version);
    return `«${title}», en ${dirname(executable()).replace(process.env.USERPROFILE, '%USERPROFILE%')}`;
  });
  await step('Accesos directos', async () => {
    for (const folder of ['Desktop', 'Programs']) {
      const link = ps(`Join-Path ([Environment]::GetFolderPath('${folder}')) 'SQLGrove.lnk'`);
      assert(existsSync(link), `falta ${folder}`);
      assert.equal(ps(`(New-Object -ComObject WScript.Shell).CreateShortcut('${link}').TargetPath`).toLowerCase(), executable().toLowerCase());
    }
  });
  await closeAll();
  await use(executable());
  const uninstall = async () => {
    const path = executable();
    await closeAll();
    ps(`cmd /c '${installed()[0].QuietUninstallString}'`);
    await until('la desinstalación', () => !existsSync(path) && installed().length === 0);
  };
  await step('Desinstalar', uninstall);
  await step(`Actualizar desde la ${previous} con el botón de la aplicación`, async () => {
    assert.equal(await run(await download(previous), ['/S']), 0);
    await closeAll();
    assert.equal(installed()[0].DisplayVersion, previous);
    await mkdir(join(work, 'anterior'), { recursive: true });
    await writeFile(join(work, 'anterior', 'license.bin'), JSON.stringify({ token: 'e2e' }));
    const { page } = await open('anterior', executable());
    const offer = page.getByRole('dialog', { name: `Hay una versión nueva: ${version}` });
    await offer.waitFor({ timeout: 60_000 });
    await shot(page, 'actualizar');
    await offer.getByRole('button', { name: 'Actualizar ahora' }).click();
    await until('la versión nueva instalada', () => installed()[0]?.DisplayVersion === version, 240);
    const title = await until('que se abra sola', windowTitle, 90);
    await sleep(4000);
    await desktop('actualizada');
    const file = ps(`(Get-Item '${executable()}').VersionInfo.ProductVersion`);
    assert(file.startsWith(version), file);
    return `«${title}» ${file}`;
  });
  await step('Abrir la actualizada', async () => {
    await closeAll();
    const session = await open('anterior', executable());
    try {
      assert.equal(await session.app.evaluate(({ app }) => app.getVersion()), version);
    } finally {
      await shut(session);
    }
  });
  await step('Desinstalar la actualizada', uninstall);
}
console.log(`${results.filter(Boolean).length} de ${results.length} pasos bien`);
process.exit(results.every(Boolean) ? 0 : 1);
