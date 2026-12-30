import { describe, expect, it } from 'vitest';
import type { Organisation } from '../../src/domain/organisation.schema.js';
import { captionWithoutPicture, readCaption } from '../../src/intake/logo.js';
import { backgroundInFilename } from '../../src/intake/logo-background.js';
import { HOST } from '../support/deck-fixtures.js';

const orgs: Organisation[] = ['Sprocket UG', 'Bright Light', 'Dark Matter Works'].map(
  (name, i) => ({ ...HOST, _id: `${'b'.repeat(23)}${String(i)}`, name }),
);
const read = (caption: string) => {
  const { name, claim } = readCaption(caption, orgs);
  return [name, claim?.background, claim?.bare];
};

describe('the background in a caption', () => {
  it.each([
    ['Sprocket UG logo for light background', 'light'],
    ['Sprocket UG logo for dark background', 'dark'],
    ['Sprocket UG logo, for a dark background.', 'dark'],
    ['Sprocket UG logo (for light backgrounds)', 'light'],
    ['Sprocket UG logo — on light', 'light'],
    ['Sprocket UG on dark logo', 'dark'],
    ['Logo of Sprocket UG on a dark background', 'dark'],
    ['Sprocket UG logo, dark background', 'dark'],
    ['Sprocket UG logo\nfor dark background', 'dark'],
    ['Sprocket UG logo для светлого фона', 'light'],
    ['Sprocket UG logo для тёмного фона', 'dark'],
    ['Sprocket UG logo для темного фона', 'dark'],
    ['Sprocket UG logo для те\u0308много фона', 'dark'],
    ['Sprocket UG logo на светлом фоне', 'light'],
    ['Sprocket UG logo на тёмном', 'dark'],
    ['Sprocket UG logo для світлого фону', 'light'],
    ['Sprocket UG logo для темного тла', 'dark'],
    ['Sprocket UG logo на світлому тлі', 'light'],
  ])('%s', (caption, background) => {
    expect(read(caption)).toEqual(['Sprocket UG', background, false]);
  });
  it.each([
    ['Sprocket UG logo dark', 'dark'],
    ['Sprocket UG logo, light', 'light'],
    ['Sprocket UG dark logo', 'dark'],
    ['Sprocket UG logo (dark version)', 'dark'],
    ['Sprocket UG logo тёмный', 'dark'],
  ])('a bare word: %s', (caption, background) => {
    expect(read(caption)).toEqual(['Sprocket UG', background, true]);
  });
  it('a word of a stored name is the name', () => {
    expect(read('Bright Light logo')).toEqual(['Bright Light', undefined, undefined]);
    expect(read('Logo for Dark Matter Works')).toEqual(['Dark Matter Works', undefined, undefined]);
    expect(read('Bright Light logo dark')).toEqual(['Bright Light', 'dark', true]);
    expect(read('Bright Light logo for dark background')).toEqual(['Bright Light', 'dark', false]);
  });
  it('both, or neither, is no claim', () => {
    expect(read('Sprocket UG logo for light and dark backgrounds')).toEqual([
      'Sprocket UG',
      undefined,
      undefined,
    ]);
    expect(read('Sprocket UG logo')).toEqual(['Sprocket UG', undefined, undefined]);
  });
  it('sent with no picture, it is still seen as a caption', () => {
    expect(captionWithoutPicture('Sprocket UG logo for dark background', orgs)).toBe('Sprocket UG');
  });
});

describe('the hint in a file name', () => {
  it.each([
    ['sprocket-logo-horizontal-dark.svg', 'dark', true],
    ['sprocket_logo_light.png', 'light', true],
    ['sprocket-white.svg', 'dark', true],
    ['sprocket-reverse-rgb.pdf', 'dark', true],
    ['sprocket-on-dark.svg', 'dark', false],
    ['sprocket-dark-on-light.svg', 'light', false],
    ['sprocket-on-white.svg', 'light', false],
  ])('%s', (name, background, bare) => {
    expect(backgroundInFilename(name)).toMatchObject({ background, bare, from: 'filename' });
  });
  it.each(['sprocket.svg', 'darkroom-logo.svg', 'x-light-dark.svg'])('nothing in %s', (name) => {
    expect(backgroundInFilename(name)).toBeUndefined();
  });
});
