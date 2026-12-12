import { describe, expect, it } from 'vitest';
import { expandNick, jaroWinkler, nameScore, normalize, stripAccents } from '../worker/lib/util';

describe('name normalization and matching', () => {
  it('strips accents and punctuation consistently', () => {
    expect(stripAccents('Sofía Fernández-Ramírez')).toBe('Sofia Fernandez-Ramirez');
    expect(stripAccents('Naïka Étienne')).toBe('Naika Etienne');
    expect(normalize('  Dariel   Ramírez!!  ')).toBe('dariel ramirez');
    expect(normalize('Jean-Baptiste, K.')).toBe('jean baptiste k');
    expect(normalize('')).toBe('');
  });

  it('expands common youth nicknames', () => {
    expect(expandNick('josh')).toEqual(['josh', 'joshua']);
    expect(expandNick('sam')).toContain('samuel');
    expect(expandNick('sam')).toContain('samantha');
    expect(expandNick('manny')).toContain('emmanuel');
    expect(expandNick('dariel')).toEqual(['dariel']);
  });

  it('computes jaro-winkler similarity accurately', () => {
    expect(jaroWinkler('ramirez', 'ramirez')).toBe(1);
    expect(jaroWinkler('', 'ramirez')).toBe(0);
    expect(jaroWinkler('ramirez', 'ramires')).toBeGreaterThan(0.9);
    expect(jaroWinkler('dariel', 'tyrese')).toBeLessThan(0.6);
  });

  it('scores exact matches, accents, nicknames, initials, abbreviations, and aliases', () => {
    // Exact alias always returns 0.99 regardless of accents/punctuation
    expect(nameScore('Dariel Rmz', 'Dariel', 'Ramírez', ['Dariel Rmz'])).toBe(0.99);
    expect(nameScore('DARIEL  RMZ!', 'Dariel', 'Ramírez', ['dariel rmz'])).toBe(0.99);

    // Accents removed
    expect(nameScore('Sofia Fernandez', 'Sofía', 'Fernández')).toBeGreaterThanOrEqual(0.95);

    // Nickname expansion
    expect(nameScore('Josh Carter', 'Joshua', 'Carter')).toBeGreaterThanOrEqual(0.95);
    expect(nameScore('Manny Vilsaint', 'Emmanuel', 'Vilsaint')).toBeGreaterThanOrEqual(0.95);

    // Initials
    expect(nameScore('Dariel R.', 'Dariel', 'Ramírez')).toBeGreaterThanOrEqual(0.85);
    expect(nameScore('J. Carter', 'Joshua', 'Carter')).toBeGreaterThanOrEqual(0.85);

    // Consonant abbreviation of last name
    expect(nameScore('Dariel Rmz', 'Dariel', 'Ramírez')).toBeGreaterThanOrEqual(0.9);
    expect(nameScore('Alexa Rdz', 'Alexa', 'Rodríguez')).toBeGreaterThanOrEqual(0.9);

    // Non-matching names stay low
    expect(nameScore('Tyrese Williams', 'Dariel', 'Ramírez')).toBeLessThan(0.5);
    expect(nameScore('', 'Dariel', 'Ramírez')).toBe(0);
  });
});
