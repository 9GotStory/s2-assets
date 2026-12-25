import * as crypto from 'node:crypto';
import { expect, type Locator } from '@playwright/test';

// What the journeys of the refusals in Thai share (#365; #368 retro).

// The retry token of one write a journey makes through a service.
export const retry = () => ({ retryToken: crypto.randomUUID() });

export const bangkokToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Bangkok' }).format(new Date());

export const daysAgo = (days: number) => new Date(Date.parse(`${bangkokToday()}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);

// The date as the pages show it.
export const thai = (date: string) => new Intl.DateTimeFormat('th-TH', { dateStyle: 'long', timeZone: 'UTC' }).format(new Date(`${date}T00:00:00Z`));

// No refusal on these pages holds an English word or a field's name from the API; a journey's data is all in Thai.
export const expectThaiAlone = async (refusal: Locator) => expect(await refusal.innerText()).not.toMatch(/[A-Za-z[\]_]/);
