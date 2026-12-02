import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { validatePacks } from './validate-packs.mjs'
import { ENGINE_SLUG } from '../src/game/container.ts'

const [distArg, outputArg] = process.argv.slice(2)
if (!distArg || !outputArg) throw new Error('Usage: node scripts/package-diagnostic.mjs <built-dist> <new-output-directory>')

const dist = path.resolve(distArg)
const output = path.resolve(outputArg)
if (fs.existsSync(output)) throw new Error(`Output already exists: ${output}`)
const indexPath = path.join(dist, 'index.html')
const index = fs.readFileSync(indexPath, 'utf8')
if (!index.includes('<script ')) throw new Error('Built index.html has no application script')
const languages = validatePacks()
const coreDir = path.join(output, `${ENGINE_SLUG}-core`)
fs.mkdirSync(coreDir, { recursive: true })

for (const entry of fs.readdirSync(dist)) {
  if (entry === 'lang' || entry === 'images') continue
  fs.cpSync(path.join(dist, entry), path.join(coreDir, entry), { recursive: true })
}
fs.writeFileSync(path.join(coreDir, 'index.html'), index.replace('<script ', '<script defer src="./trial-diagnostics.js"></script>\n    <script '))
fs.copyFileSync(path.join('scripts', 'trial-diagnostics.js'), path.join(coreDir, 'trial-diagnostics.js'))

function compress(directory, destination) {
  execFileSync('tar.exe', ['-a', '-c', '-f', destination, '-C', directory, ...fs.readdirSync(directory)], { stdio: 'inherit' })
}

const coreZip = path.join(output, `${ENGINE_SLUG}-core.zip`)
compress(coreDir, coreZip)
console.log(`Created diagnostic engine: ${coreZip}`)
for (const code of languages) {
  const langDir = path.join(output, `${ENGINE_SLUG}-lang-${code}`)
  const packDir = path.join(langDir, 'lang', code)
  fs.mkdirSync(path.dirname(packDir), { recursive: true })
  fs.cpSync(path.join(dist, 'lang', code), packDir, { recursive: true })
  const langZip = path.join(output, `${ENGINE_SLUG}-lang-${code}.zip`)
  compress(langDir, langZip)
  console.log(`Created language pack: ${langZip}`)
}
