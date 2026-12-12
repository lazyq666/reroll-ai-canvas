(() => {
  const icons = Object.freeze({
    midjourney: { label: 'Midjourney', src: '/static/images/providers/midjourney.svg?v=asset-79508a652339', monochrome: true },
    openai: { label: 'OpenAI', src: '/static/images/providers/chatgpt.svg?v=asset-eafa1089c000', monochrome: true },
    gemini: { label: 'Google Gemini', src: '/static/images/providers/gemini.svg?v=asset-39d2ac073ff4', monochrome: true },
    grok: { label: 'xAI Grok', src: '/static/images/providers/grok.svg?v=asset-647dd4e7bd70', monochrome: true },
    flux: { label: 'Black Forest Labs', src: '/static/images/providers/flux.svg?v=asset-a0b5fed35e0c', monochrome: true },
    doubao: { label: '豆包', src: '/static/images/providers/doubao.svg?v=asset-14ef96341f24' },
    jimeng: { label: '即梦', src: '/static/images/providers/jimeng.svg?v=asset-fe7127df2913', monochrome: true },
    volcengine: { label: '火山引擎', src: '/static/images/providers/volcengine-theme-light.svg?v=asset-30b84f5159c0', brandMark: true },
  });
  const styles = Object.freeze(['auto', 'outline', 'filled']);
  let outlineFilterSequence = 0;

  const matchVendor = (value) => {
    if (/mid[-_ ]?journey/.test(value)) return 'midjourney';
    if (/(?:^|[\s/._:-])(jimeng|即梦)(?:$|[\s/._:-])/.test(value)) return 'jimeng';
    if (/(?:doubao|seedance|seedream)/.test(value)) return 'doubao';
    if (/(?:gemini|nano[-_ ]?banana|imagen|veo|google[/:])/.test(value)) return 'gemini';
    if (/(?:grok|x[-_ ]?ai)/.test(value)) return 'grok';
    if (/(?:flux|black[-_ ]forest)/.test(value)) return 'flux';
    if (/(?:gpt|chatgpt|dall[-_ ]?e|sora|openai|codex|(?:^|[/._:-])o[134](?:$|[/._:-]))/.test(value)) return 'openai';
    if (/(?:volcengine|火山引擎)/.test(value)) return 'volcengine';
    return '';
  };

  const matchProviderBrand = (value) => {
    if (!value) return '';
    if (/(?:volcengine|火山引擎|ark\.cn-beijing|volces)/.test(value)) return 'volcengine';
    if (/(?:^|[\s/._:-])(jimeng|即梦|dreamina)(?:$|[\s/._:-])/.test(value)) return 'jimeng';
    if (/(?:mid[-_ ]?journey)/.test(value)) return 'midjourney';
    if (/(?:doubao|豆包)/.test(value)) return 'doubao';
    if (/(?:google|gemini|vertex|aistudio)/.test(value)) return 'gemini';
    if (/(?:grok|x[-_ ]?ai)/.test(value)) return 'grok';
    if (/(?:black[-_ ]?forest|bfl\b|flux)/.test(value)) return 'flux';
    if (/(?:openai|chatgpt)/.test(value)) return 'openai';
    return '';
  };

  const genericProviderSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="6.5" rx="2"></rect><rect x="3" y="13.5" width="18" height="6.5" rx="2"></rect><circle cx="7.5" cy="7.25" r="1" fill="currentColor" stroke="none"></circle><circle cx="7.5" cy="16.75" r="1" fill="currentColor" stroke="none"></circle></svg>';
  const genericModelSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1.8"></rect><rect x="14" y="3" width="7" height="7" rx="1.8"></rect><rect x="8.5" y="14" width="7" height="7" rx="1.8"></rect></svg>';

  const resolveBrand = (model = '', providerId = '', providerName = '') => {
    const modelKey = String(model || '').trim().toLowerCase();
    const providerKey = `${providerId || ''} ${providerName || ''}`.trim().toLowerCase();
    const brandId = matchVendor(modelKey) || matchVendor(providerKey);
    if (brandId && icons[brandId]) {
      return { id: brandId, ...icons[brandId], fallback: false };
    }
    const i18n = typeof window !== 'undefined' ? (window.StudioI18n || window.I18n) : null;
    const translatedOther = i18n && typeof i18n.t === 'function'
      ? i18n.t('smart.modelPickerOtherModels')
      : '';
    return {
      id: 'other',
      label: translatedOther && translatedOther !== 'smart.modelPickerOtherModels' ? translatedOther : 'Other models',
      src: '',
      monochrome: false,
      brandMark: false,
      fallback: true,
    };
  };

  const resolveProvider = (providerId = '', providerName = '') => {
    const providerKey = `${providerId || ''} ${providerName || ''}`.trim().toLowerCase();
    const matched = matchProviderBrand(providerKey);
    const displayLabel = String(providerName || providerId || '').trim();
    if (matched && icons[matched]) {
      return {
        id: String(providerId || matched).trim(),
        label: displayLabel || icons[matched].label,
        src: icons[matched].src,
        monochrome: Boolean(icons[matched].monochrome),
        brandMark: Boolean(icons[matched].brandMark),
        isGeneric: false,
      };
    }
    return {
      id: String(providerId || 'custom').trim(),
      label: displayLabel,
      src: '',
      monochrome: false,
      brandMark: false,
      isGeneric: true,
    };
  };

  const providerIconMarkup = (providerId = '', providerName = '') => {
    const info = resolveProvider(providerId, providerName);
    const titleAttr = info.label ? ` title="${escapeAttribute(info.label)}"` : '';
    if (info.isGeneric || !info.src) {
      return `<span class="model-vendor-icon model-provider-icon model-vendor-icon--fallback" data-provider-generic="true"${titleAttr} aria-hidden="true">${genericProviderSvg}</span>`;
    }
    const classes = `model-vendor-icon model-provider-icon model-vendor-icon--filled${info.brandMark ? ' model-vendor-icon--brand-mark' : ''}`;
    const art = `<img src="${escapeAttribute(info.src)}" alt=""${info.monochrome ? ' data-monochrome="true"' : ''}>`;
    return `<span class="${classes}"${titleAttr} aria-hidden="true">${art}</span>`;
  };

  const resolve = (model = '', providerId = '', providerName = '') => {
    const modelKey = String(model || '').trim().toLowerCase();
    const providerKey = `${providerId || ''} ${providerName || ''}`.trim().toLowerCase();
    const vendor = matchVendor(modelKey) || matchVendor(providerKey);
    return vendor ? icons[vendor] : null;
  };

  const normalizeStyle = (style = 'auto') => styles.includes(style) ? style : 'auto';
  const escapeAttribute = (value) => String(value || '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
  const genericOutlineIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="2"></rect><rect x="14" y="3" width="7" height="7" rx="2"></rect><rect x="8.5" y="14" width="7" height="7" rx="2"></rect></svg>';
  const genericFilledIcon = '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="3" y="3" width="7" height="7" rx="2"></rect><rect x="14" y="3" width="7" height="7" rx="2"></rect><rect x="8.5" y="14" width="7" height="7" rx="2"></rect></svg>';
  const outlineIcon = (icon) => {
    const filterId = `model-icon-outline-${outlineFilterSequence += 1}`;
    return `<svg class="model-vendor-icon__outline-art" viewBox="0 0 24 24" aria-hidden="true"><defs><filter id="${filterId}" x="-25%" y="-25%" width="150%" height="150%" color-interpolation-filters="sRGB"><feMorphology in="SourceAlpha" operator="dilate" radius="1.15" result="dilated"></feMorphology><feMorphology in="SourceAlpha" operator="erode" radius="0.65" result="eroded"></feMorphology><feComposite in="dilated" in2="eroded" operator="out" result="outline"></feComposite><feFlood flood-color="currentColor" result="outlineColor"></feFlood><feComposite in="outlineColor" in2="outline" operator="in"></feComposite></filter></defs><image href="${escapeAttribute(icon.src)}" x="0" y="0" width="24" height="24" preserveAspectRatio="${icon.brandMark ? 'xMinYMid slice' : 'xMidYMid meet'}" filter="url(#${filterId})"></image></svg>`;
  };
  const markup = (model = '', providerId = '', providerName = '', requestedStyle = 'auto') => {
    const icon = resolve(model, providerId, providerName);
    const style = normalizeStyle(requestedStyle);
    const renderedStyle = style === 'auto' ? (icon ? 'filled' : 'outline') : style;
    if (!icon) {
      const genericIcon = renderedStyle === 'filled' ? genericFilledIcon : genericOutlineIcon;
      return `<span class="model-vendor-icon model-vendor-icon--fallback model-vendor-icon--${renderedStyle}" data-icon-style="${renderedStyle}" aria-hidden="true">${genericIcon}</span>`;
    }
    const classes = `model-vendor-icon model-vendor-icon--${renderedStyle}${icon.brandMark ? ' model-vendor-icon--brand-mark' : ''}`;
    const art = renderedStyle === 'outline'
      ? outlineIcon(icon)
      : `<img src="${escapeAttribute(icon.src)}" alt=""${icon.monochrome ? ' data-monochrome="true"' : ''}>`;
    return `<span class="${classes}" data-icon-style="${renderedStyle}" title="${escapeAttribute(icon.label)}" aria-hidden="true">${art}</span>`;
  };

  window.ModelVendorIcons = Object.freeze({ icons, styles, normalizeStyle, resolve, markup });
  window.ModelProviderTaxonomy = Object.freeze({
    genericProviderSvg,
    genericModelSvg,
    resolveBrand,
    resolveProvider,
    providerIconMarkup,
  });
})();
