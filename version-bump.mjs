import { readFile, writeFile } from 'node:fs/promises';

const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'));
const manifest = await readJson('manifest.json');
const { version } = await readJson('package.json');
const versions = await readJson('versions.json');
manifest.version = version;
versions[version] = manifest.minAppVersion;
await writeFile('manifest.json', JSON.stringify(manifest, null, '\t') + '\n');
await writeFile('versions.json', JSON.stringify(versions, null, 2) + '\n');
