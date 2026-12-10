// Run the mock Kroger API on :9911 for manual testing (npm run dev:mock in another terminal).
import { startMockKroger } from './mock-kroger.mjs';
const { state } = await startMockKroger({ port: 9911 });
console.log('mock Kroger API on http://localhost:9911/v1 (client test-client / test-secret)');
setInterval(() => {}, 1 << 30);
process.on('SIGINT', () => {
	console.log(`cart adds received: ${JSON.stringify(state.cart)}`);
	process.exit(0);
});
