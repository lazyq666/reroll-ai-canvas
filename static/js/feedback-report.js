(function(){
    const {safeText, safeObject} = window.SmartCanvasModules.generationFailureFeedback;
    const encode = new TextEncoder();
    const types = {png:'image/png', jpg:'image/jpeg', gif:'image/gif', webp:'image/webp'};

    function plainText(value){
        return safeText(value)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/([\\`*_[\]])/g, '\\$1');
    }

    function previewDiagnostics(value){
        return JSON.stringify(safeObject(value) || {}, null, 2);
    }

    function markdown({kind, title, body, diagnostics, includeDiagnostics=true}, tr, paths=[]){
        const type = tr(kind === 'suggestion' ? 'feedback.suggestion' : 'feedback.bug');
        const heading = plainText(title).replace(/\s+/g, ' ').trim() || type;
        const parts = [`# ${heading}`, `**${tr('feedback.type')}** ${type}`, plainText(body).trim()];
        if(includeDiagnostics && diagnostics){
            const content = previewDiagnostics(diagnostics);
            let longest = 2;
            for(const match of content.matchAll(/`+/g)) longest = Math.max(longest, match[0].length);
            const fence = '`'.repeat(longest + 1);
            parts.push(`## ${tr('feedback.diagnostics')}\n\n${fence}json\n${content}\n${fence}`);
        }
        if(paths.length){
            const figures = paths.map((path, index) =>
                `![${tr('feedback.screenshot').replace('{number}', String(index + 1))}](${path})`
            );
            parts.push(`## ${tr('feedback.screenshots')}\n\n${figures.join('\n\n')}`);
        }
        return parts.filter(Boolean).join('\n\n') + '\n';
    }

    async function readScreenshot(file){
        const bytes = new Uint8Array(await file.slice(0, 12).arrayBuffer());
        const has = (...signature) => signature.every((byte, index) => bytes[index] === byte);
        const header = String.fromCharCode(...bytes);
        let extension = '';
        if(has(137, 80, 78, 71, 13, 10, 26, 10)) extension = 'png';
        else if(has(255, 216, 255)) extension = 'jpg';
        else if(header.startsWith('GIF87a') || header.startsWith('GIF89a')) extension = 'gif';
        else if(header.startsWith('RIFF') && header.slice(8) === 'WEBP') extension = 'webp';
        return extension ? {extension, blob:file.slice(0, file.size, types[extension])} : null;
    }

    const crcTable = Uint32Array.from({length:256}, (_, byte) => {
        for(let bit = 0; bit < 8; bit++) byte = (byte >>> 1) ^ ((byte & 1) ? 0xedb88320 : 0);
        return byte;
    });

    function crc32(bytes){
        let crc = 0xffffffff;
        for(const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff];
        return (crc ^ 0xffffffff) >>> 0;
    }

    // Store entries verbatim so the images keep their original bytes.
    async function zip(files){
        const localRecords = [];
        const directory = [];
        let offset = 0;
        let directorySize = 0;
        for(const file of files){
            const name = encode.encode(file.name);
            const bytes = new Uint8Array(await file.blob.arrayBuffer());
            const crc = crc32(bytes);
            const local = new DataView(new ArrayBuffer(30));
            local.setUint32(0, 0x04034b50, true);
            local.setUint16(4, 20, true);
            local.setUint16(6, 0x0800, true); // UTF-8 file names
            local.setUint16(12, 0x0021, true); // January 1, 1980
            local.setUint32(14, crc, true);
            local.setUint32(18, bytes.length, true);
            local.setUint32(22, bytes.length, true);
            local.setUint16(26, name.length, true);
            localRecords.push(local.buffer, name, file.blob);

            const entry = new DataView(new ArrayBuffer(46));
            entry.setUint32(0, 0x02014b50, true);
            entry.setUint16(4, 20, true);
            new Uint8Array(entry.buffer, 6, 26).set(new Uint8Array(local.buffer, 4));
            entry.setUint32(42, offset, true);
            directory.push(entry.buffer, name);
            offset += local.byteLength + name.length + bytes.length;
            directorySize += entry.byteLength + name.length;
        }
        const end = new DataView(new ArrayBuffer(22));
        end.setUint32(0, 0x06054b50, true);
        end.setUint16(8, files.length, true);
        end.setUint16(10, files.length, true);
        end.setUint32(12, directorySize, true);
        end.setUint32(16, offset, true);
        return new Blob([...localRecords, ...directory, end.buffer], {type:'application/zip'});
    }

    async function downloadFile(report, tr, date=new Date()){
        const base = 'reroll-feedback-' + date.toISOString().replace(/\.\d{3}Z$/, 'Z').replaceAll(':', '-');
        const images = (report.screenshots || []).map((image, index) => ({
            name:`screenshots/${index + 1}.${image.extension}`,
            blob:image.blob,
        }));
        const document = new Blob([markdown(report, tr, images.map(image => image.name))], {
            type:'text/markdown;charset=utf-8',
        });
        if(!images.length) return {filename:`${base}.md`, blob:document};
        return {filename:`${base}.zip`, blob:await zip([{name:'report.md', blob:document}, ...images])};
    }

    window.StudioFeedbackReport = Object.freeze({markdown, previewDiagnostics, readScreenshot, downloadFile});
})();
