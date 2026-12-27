import '@testing-library/jest-dom/vitest';
import { afterEach, beforeAll, vi } from 'vitest';
import { createElement } from 'react';
import { cleanup } from '@testing-library/react';
import i18n from '../locales';

// Iconify fetches icon data over the network and sets state on a timer, which
// fires after jsdom teardown ("window is not defined"). Render a static stub.
vi.mock('@iconify/react/offline', () => ({
  Icon: ({ icon }: { icon?: unknown }) => createElement('span', { 'data-icon': typeof icon === 'string' ? icon : undefined, 'aria-hidden': true }),
}));

// Deterministic English strings regardless of the runner's locale.
beforeAll(async () => {
  await i18n.changeLanguage('en');
});

afterEach(() => {
  cleanup();
});
