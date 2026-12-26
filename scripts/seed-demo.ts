// Creates the public test logins listed in README.md on a running server.
// Usage: npm run seed:demo (set BASE_URL for a deployed server). Safe to run again.
import { call } from './lib.js';

/** Public on purpose. They have no admin rights, and must never be used for anything real. */
const password = 'tomato-demo-2026';
const spot = { lat: 12.9716, lng: 77.5946 };
const accounts = [
  { email: 'customer@tomato.example', name: 'Demo Customer', role: 'customer' },
  { email: 'restaurant@tomato.example', name: 'Demo Restaurant', role: 'restaurant', ...spot },
  { email: 'rider@tomato.example', name: 'Demo Rider', role: 'rider', capacity: 2, ...spot },
];

for (const account of accounts) {
  const created = await call('POST', '/api/auth/register', { body: { ...account, password } });
  const login = await call('POST', '/api/auth/login', { body: { email: account.email, password } });
  if (login.status !== 200) {
    console.error(`${account.email}: cannot log in (${login.status} ${login.body.error?.code})`);
    process.exitCode = 1;
  } else console.log(`${account.email}: ${created.status === 201 ? 'created' : 'already there'}, id ${login.body.user.id}`);
}
