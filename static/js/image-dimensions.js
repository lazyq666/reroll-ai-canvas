/* Shared pixel-dimension validation. Limits come from the model capability catalog. */
(() => {
    const INTEGER_PATTERN = /^[0-9]{1,5}$/;
    function active(width, height) {
        return String(width ?? '').trim() !== '' || String(height ?? '').trim() !== '';
    }
    function validate(widthValue, heightValue, limits) {
        if(!limits) return 'unsupported';
        const rawWidth = String(widthValue ?? ''), rawHeight = String(heightValue ?? '');
        if(rawWidth.trim() === '' || rawHeight.trim() === '') return 'incomplete';
        if(!INTEGER_PATTERN.test(rawWidth) || !INTEGER_PATTERN.test(rawHeight)) return 'integer';
        const width = Number(rawWidth), height = Number(rawHeight);
        if(width <= 0 || height <= 0) return 'positive';
        if(Math.max(width,height) > limits.maximum_edge) return 'edge';
        if(width % limits.multiple !== 0 || height % limits.multiple !== 0) return 'multiple';
        if(Math.max(width,height) > Math.min(width,height) * limits.maximum_aspect) return 'aspect';
        if(width * height < limits.minimum_pixels) return 'minimum_pixels';
        if(width * height > limits.maximum_pixels) return 'maximum_pixels';
        return '';
    }
    globalThis.RerollImageDimensions = Object.freeze({active,validate});
})();
