// Learn more: https://github.com/testing-library/jest-dom
import '@testing-library/jest-dom'


// jsdom omits Node globals used by the server-side AWS SDK.
const { TextEncoder, TextDecoder } = require('node:util');
if (!globalThis.TextEncoder) globalThis.TextEncoder = TextEncoder;
if (!globalThis.TextDecoder) globalThis.TextDecoder = TextDecoder;
