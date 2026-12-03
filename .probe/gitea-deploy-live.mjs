import { resolveGitea } from '../src/deployment.ts'
import { testMachine } from '../tests/fixtures/deployment.ts'
const deployment = await resolveGitea(testMachine({ stateDir: '/tmp/dsh-gitea-deploy' }), {
  baseUrl: 'http://172.10.0.90:3000',
  repository: 'xushichao/dsh-probe',
  tokenFile: process.env.TOKEN_FILE,
  account: 'dsh-agent',
})
console.log(JSON.stringify({ provider: deployment.provider, repository: deployment.repository,
  login: deployment.github.login, email: deployment.gitea?.email, cli: deployment.github.cli }, null, 1))