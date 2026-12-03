import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { resolveGitea } from '../src/deployment.ts'
import { writeEnvironment } from '../src/infra/environment.ts'
import { testMachine } from '../tests/fixtures/deployment.ts'
const stateDir = mkdtempSync('/tmp/gitea-env-')
const deployment = await resolveGitea(testMachine({ stateDir }), {
  baseUrl: 'http://172.10.0.90:3000', repository: 'xushichao/dsh-probe', tokenFile: process.env.TOKEN_FILE, account: 'dsh-agent',
})
await writeEnvironment(deployment, [])
const wrapper = join(stateDir, 'gitea-gh')
console.log('wrapper', existsSync(wrapper), 'gh shim', existsSync(join(stateDir, 'worker-bin', 'gh')))
console.log('gitconfig origin line:', readFileSync(join(stateDir, 'worker-gitconfig'), 'utf8').split('\n').filter(line => line.includes('credential')).join(' | '))
console.log('stateDir', stateDir)