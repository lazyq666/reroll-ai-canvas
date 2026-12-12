// Camera fit and motion shared by Smart Canvas and the placement demo.
(function installViewportReveal(root){
    const MIN_CONTEXT_SCALE = 0.35;
    const animations = new WeakMap();

    function offsetForAxis(offset, start, length, size, inset, currentScale, scale){
        const center = size / 2;
        const projected = center + (offset - center) * scale / currentScale;
        const min = inset - start * scale;
        const max = size - inset - (start + length) * scale;
        return min <= max
            ? Math.min(max, Math.max(min, projected))
            : center - (start + length / 2) * scale;
    }

    // In fit mode, context encloses the focus and any nodes worth keeping on screen.
    function target(viewport, size, bounds, {padding=24,fit=false,context=null,minScale=0}={}){
        if(!bounds || !(size.width > 0 && size.height > 0)) return null;
        const currentScale = Math.max(minScale, Number(viewport.scale) || 1);
        const inset = Math.max(0, Number(padding) || 0) * (fit ? 1 : currentScale);
        const horizontalInset = fit ? Math.min(inset, size.width / 4) : inset;
        const verticalInset = fit ? Math.min(inset, size.height / 4) : inset;
        const fitScale = rect => Math.min(
            (size.width - horizontalInset * 2) / Math.max(1, rect.width),
            (size.height - verticalInset * 2) / Math.max(1, rect.height)
        );
        const targetBounds = fit && context && fitScale(context) >= Math.min(currentScale, MIN_CONTEXT_SCALE)
            ? context : bounds;
        const scale = fit ? Math.max(minScale, Math.min(currentScale, fitScale(targetBounds))) : currentScale;
        const {x,y,width,height} = targetBounds;
        return {
            x:offsetForAxis(viewport.x, x, Math.max(1,width), size.width, horizontalInset, currentScale, scale),
            y:offsetForAxis(viewport.y, y, Math.max(1,height), size.height, verticalInset, currentScale, scale),
            scale
        };
    }

    function cancel(element){
        animations.get(element)?.cancel();
        animations.delete(element);
    }

    function move(element, apply, {smooth=true}={}){
        const from = smooth && element.animate && !root.matchMedia?.('(prefers-reduced-motion: reduce)').matches
            ? root.getComputedStyle(element).transform : '';
        cancel(element);
        apply();
        if(!from || from === 'none') return;
        const animation = element.animate([{transform:from},{transform:element.style.transform}], {
            duration:280,
            easing:'cubic-bezier(.22,.74,.22,1)'
        });
        animations.set(element, animation);
        animation.onfinish = () => {
            if(animations.get(element) === animation) animations.delete(element);
        };
    }

    const reveal = Object.freeze({target,move,cancel});
    root.SmartCanvasModules = root.SmartCanvasModules || {};
    root.SmartCanvasModules.viewportReveal = reveal;
})(typeof window !== 'undefined' ? window : globalThis);
