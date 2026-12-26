import { describe, expect, it } from 'vitest';
import { MAX_ELEMENTS, TEXT_MAX, observe } from '../../src/content/snapshot';

const mount = (html: string): Document => {
  document.body.innerHTML = html;
  return document;
};

describe('observe', () => {
  it('numbers visible interactive elements inside a consent container', () => {
    const doc = mount(`
      <div id="cky-box" class="cky-consent-container">
        <p>We use cookies</p>
        <button>Reject all</button>
        <button>Accept all</button>
        <a href="/more">Manage cookies</a>
      </div>`);
    const { observation } = observe(doc);
    expect(observation.hasBanner).toBe(true);
    expect(observation.elements.map((e) => e.index)).toEqual([0, 1, 2]);
    expect(observation.elements.map((e) => e.text)).toEqual([
      'Reject all',
      'Accept all',
      'Manage cookies',
    ]);
    expect(observation.elements[0].tag).toBe('button');
    expect(observation.elements[0].containerHint).toContain('cky-box');
    expect(observation.bannerSummary).toContain('cky-box');
  });

  it('ignores hidden consent containers', () => {
    const doc = mount(
      '<div id="cookie-banner" style="display:none"><button>Reject all</button></div>',
    );
    const { observation } = observe(doc);
    expect(observation.hasBanner).toBe(false);
    expect(observation.elements).toEqual([]);
  });

  it('observes role=dialog containers even without consent vocabulary', () => {
    const doc = mount(
      '<div role="dialog" aria-modal="true"><button>Continue without accepting</button></div>',
    );
    const { observation } = observe(doc);
    expect(observation.hasBanner).toBe(true);
    expect(observation.elements).toHaveLength(1);
    expect(observation.elements[0].text).toBe('Continue without accepting');
  });

  it('excludes footer cookie statements', () => {
    const doc = mount(`
      <footer class="cookie-notice"><a href="/cookies">Cookie policy</a></footer>
      <div class="consent-banner"><button>Reject all</button></div>`);
    const { observation } = observe(doc);
    expect(observation.elements.map((e) => e.text)).toEqual(['Reject all']);
  });

  it('caps the element list at MAX_ELEMENTS', () => {
    const buttons = Array.from(
      { length: MAX_ELEMENTS + 5 },
      (_, i) => `<button>b${i}</button>`,
    ).join('');
    const doc = mount(`<div id="consent"><div class="consent-wrap">${buttons}</div></div>`);
    const { observation } = observe(doc);
    expect(observation.elements).toHaveLength(MAX_ELEMENTS);
    expect(observation.elements.at(-1)!.index).toBe(MAX_ELEMENTS - 1);
  });

  it('truncates long button text to TEXT_MAX characters', () => {
    const doc = mount(`<div id="consent-box"><button>${'x'.repeat(200)}</button></div>`);
    const { observation } = observe(doc);
    expect(observation.elements[0].text).toHaveLength(TEXT_MAX);
  });

  it('reports no banner on a plain page', () => {
    const doc = mount('<main><h1>Hi</h1><button>Buy now</button></main>');
    const { observation } = observe(doc);
    expect(observation.hasBanner).toBe(false);
    expect(observation.elements).toEqual([]);
    expect(observation.bannerSummary).toBe('');
  });

  it('describes checkboxes by aria-label and keeps element references index-aligned', () => {
    const doc = mount(`
      <div id="usercentrics-mobile"><input type="checkbox" aria-label="Marketing"></div>`);
    const result = observe(doc);
    expect(result.observation.elements[0].text).toBe('Marketing');
    expect(result.elements[0]).toBe(doc.querySelector('input'));
    expect(result.containers[0]).toBe(doc.querySelector('#usercentrics-mobile'));
  });
});
