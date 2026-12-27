import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach, vi } from 'vitest';

afterEach(cleanup);
// The files of one worker share `process.env`, so a stub left behind reaches the next file.
afterEach(() => void vi.unstubAllEnvs());
