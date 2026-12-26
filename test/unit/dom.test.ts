import { describe, expect, it } from 'vitest';
import { isVisible, sleep } from '../../src/content/dom';

const mount = (html: string): Document => {
  document.body.innerHTML = html;
  return document;
};

describe('isVisible', () => {
  it('is true for a plain visible element', () => {
    const doc = mount('<button>Reject all</button>');
    expect(isVisible(doc.querySelector('button')!)).toBe(true);
  });

  it('is false when the element itself is display:none', () => {
    const doc = mount('<button style="display:none">x</button>');
    expect(isVisible(doc.querySelector('button')!)).toBe(false);
  });

  it('is false when an ancestor is display:none', () => {
    const doc = mount('<div style="display:none"><button>x</button></div>');
    expect(isVisible(doc.querySelector('button')!)).toBe(false);
  });

  it('is false when an ancestor is visibility:hidden', () => {
    const doc = mount('<div style="visibility:hidden"><button>x</button></div>');
    expect(isVisible(doc.querySelector('button')!)).toBe(false);
  });
});

describe('sleep', () => {
  it('resolves after the given delay', async () => {
    const start = Date.now();
    await sleep(20);
    expect(Date.now() - start).toBeGreaterThanOrEqual(15);
  });
});
