import { describe, expect, it } from 'vitest';
import { MAX_ELEMENTS, TEXT_MAX, hasConsentCandidates, observe } from '../../src/content/snapshot';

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

  it('caps the element list at MAX_ELEMENTS and reports how many were omitted', () => {
    const buttons = Array.from(
      { length: MAX_ELEMENTS + 5 },
      (_, i) => `<button>b${i}</button>`,
    ).join('');
    const doc = mount(`<div id="consent"><div class="consent-wrap">${buttons}</div></div>`);
    const { observation } = observe(doc);
    expect(observation.elements).toHaveLength(MAX_ELEMENTS);
    expect(observation.elements.at(-1)!.index).toBe(MAX_ELEMENTS - 1);
    expect(observation.omittedElements).toBe(5);
  });

  it('reports no omitted elements when the snapshot fits under the cap', () => {
    const doc = mount('<div id="consent"><button>Reject all</button></div>');
    expect(observe(doc).observation.omittedElements).toBe(0);
  });

  it('deduplicates nested consent containers to the top-level one', () => {
    const doc = mount(`
      <div id="cookie-banner" class="consent">
        <div class="consent-inner"><button>Reject all</button></div>
      </div>`);
    const result = observe(doc);
    expect(result.containers).toHaveLength(1);
    expect(result.containers[0]).toBe(doc.querySelector('#cookie-banner'));
    expect(result.observation.bannerSummary).toBe('#cookie-banner');
    expect(result.observation.elements).toHaveLength(1);
  });

  it('prioritizes buttons and checkboxes over links and text inputs when capping', () => {
    const doc = mount(`
      <div id="consent">
        <a href="/policy">Cookie policy</a>
        <input type="text" placeholder="email">
        <button>Reject all</button>
        <input type="checkbox" aria-label="Marketing">
      </div>`);
    const { observation } = observe(doc);
    expect(observation.elements.map((e) => e.text)).toEqual([
      'Reject all',
      'Marketing',
      'Cookie policy',
      'email',
    ]);
    expect(observation.elements.map((e) => e.tag)).toEqual(['button', 'input', 'a', 'input']);
  });

  it('ignores consent wrapper containers whose banner children are hidden', () => {
    const doc = mount(`
      <div id="onetrust-consent-sdk">
        <div id="onetrust-banner-sdk" style="display:none"><button>Reject</button></div>
      </div>`);
    const result = observe(doc);
    expect(result.observation.hasBanner).toBe(false);
    expect(result.observation.bannerSummary).toBe('');
    expect(result.observation.elements).toEqual([]);
    expect(result.containers).toEqual([]);
    expect(hasConsentCandidates(doc)).toBe(true);
  });

  it('ignores structural document roots even when their classes match consent vocabulary', () => {
    const doc = mount('<main><button>Buy now</button></main>');
    document.documentElement.className = 'festive-startpage onetrust-box-closed';
    expect(observe(doc).observation.hasBanner).toBe(false);
    expect(observe(doc).observation.bannerSummary).toBe('');
    expect(hasConsentCandidates(doc)).toBe(false);
    document.body.className = 'cookie-consent-page';
    expect(observe(doc).observation.hasBanner).toBe(false);
    expect(hasConsentCandidates(doc)).toBe(false);
    document.documentElement.className = '';
    document.body.className = '';
  });

  it('finds consent containers and controls inside open shadow roots', () => {
    document.body.innerHTML = '';
    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML =
      '<div id="cookie-banner"><button>Reject all</button><button>Accept all</button></div>';
    document.body.appendChild(host);
    const result = observe(document);
    expect(result.observation.hasBanner).toBe(true);
    expect(result.observation.elements.map((e) => e.text)).toEqual(['Reject all', 'Accept all']);
    expect(result.elements[0]).toBe(shadow.querySelector('button'));
  });

  it('hasConsentCandidates finds consent-looking containers even when hidden', () => {
    expect(hasConsentCandidates(mount('<main><h1>Hi</h1></main>'))).toBe(false);
    expect(
      hasConsentCandidates(
        mount('<div id="cookie-banner" style="display:none"><button>Reject all</button></div>'),
      ),
    ).toBe(true);

    document.body.innerHTML = '';
    const host = document.createElement('div');
    host.attachShadow({ mode: 'open' }).innerHTML =
      '<div class="consent-banner"><button>Reject all</button></div>';
    document.body.appendChild(host);
    expect(hasConsentCandidates(document)).toBe(true);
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
