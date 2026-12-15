(() => {
    function desktop() {
        try {
            return window.top.rerollImageClipboard;
        } catch {
            // A page embedded by a different origin can only use its own browser APIs.
            return null;
        }
    }

    function available() {
        return Boolean(desktop()?.writePng || (navigator.clipboard?.write && window.ClipboardItem));
    }

    async function writeWeb(png, retryResolved) {
        const write = data => navigator.clipboard.write([new window.ClipboardItem({'image/png':data})]);
        // Start the browser write inside the original user gesture, even for a slow fetch.
        try {
            await write(png);
        } catch (error) {
            const blob = await png;
            if (!retryResolved) throw error;
            try {
                await write(blob);
            } catch {
                await new Promise(resolve => setTimeout(resolve, 60));
                await write(blob);
            }
        }
    }

    async function write(png, {retryResolved = false} = {}) {
        const bridge = desktop();
        let reason = 'write-failed';
        try {
            if (bridge?.writePng) {
                const result = await bridge.writePng(png);
                if (result === 'ok') return true;
                if (['denied', 'too-large', 'invalid-png', 'prepare-failed'].includes(result)) reason = result;
            } else {
                await writeWeb(png, retryResolved);
                return true;
            }
        } catch (error) {
            if (error?.name === 'NotAllowedError') reason = 'denied';
        }
        // Never log image data, source URLs, fetch errors or native exceptions.
        console.warn('Image copy failed', bridge ? 'desktop' : 'web', reason);
        return false;
    }

    window.StudioImageClipboard = Object.freeze({available, write});
})();
