import { randomBytes } from 'node:crypto'

// Each isolated desktop host is a child of the test process. Give it a new
// one-use IPC secret, unrelated to the user's Desktop session.
export function startTestHost(child) {
  const secret = randomBytes(32).toString('base64url')
  child.on('message', function onStart(message) {
    if (message.type !== 'starting') return
    child.off('message', onStart)
    child.send({ type: 'desktop-auth', secret })
  })
  return 'dsh-desktop-session=' + secret
}
