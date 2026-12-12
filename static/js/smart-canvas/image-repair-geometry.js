/* Pure original-pixel geometry shared by repair authoring and adjustment. */
(function(root){
    'use strict';
    const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
    function selectionPresent(strokes){
        return strokes.some(({tool,points})=>{
            const first=points[0], last=points.at(-1);
            return first && (tool==='brush' || (first.x!==last.x && first.y!==last.y));
        });
    }
    function paintSelection(context, strokes, color){
        context.fillStyle=color;
        context.strokeStyle=color;
        context.lineCap='round';
        context.lineJoin='round';
        for(const stroke of strokes){
            const first=stroke.points[0],last=stroke.points.at(-1);
            if(!first) continue;
            if(stroke.tool==='rectangle'){
                context.fillRect(first.x,first.y,last.x-first.x,last.y-first.y);
            }else{
                context.lineWidth=stroke.size;
                context.beginPath();
                if(stroke.points.length===1){
                    context.arc(first.x,first.y,stroke.size/2,0,2*Math.PI);
                    context.fill();
                }else{
                    context.moveTo(first.x,first.y);
                    for(const point of stroke.points.slice(1)) context.lineTo(point.x,point.y);
                    context.stroke();
                }
            }
        }
    }
    function binarizeMask(pixels){
        let selected=false;
        for(let index=0;index<pixels.length;index+=4){
            const value=pixels[index]>=128?255:0;
            pixels[index]=pixels[index+1]=pixels[index+2]=value;
            pixels[index+3]=255;
            if(value) selected=true;
        }
        return selected;
    }
    function rasterizeMask(canvas, width, height, strokes){
        canvas.width=width;
        canvas.height=height;
        const context=canvas.getContext('2d',{alpha:false,willReadFrequently:true});
        context.fillStyle='#000';
        context.fillRect(0,0,width,height);
        paintSelection(context,strokes,'#fff');
        let selected=false;
        // Bound the temporary readback buffer for large originals.
        for(let row=0;row<height;row+=128){
            const pixels=context.getImageData(0,row,width,Math.min(128,height-row));
            if(binarizeMask(pixels.data)) selected=true;
            context.putImageData(pixels,0,row);
        }
        return selected;
    }
    function featherAlpha(width,height,feather){
        const alpha = new Uint8ClampedArray(width*height);
        // Zero-hardness eraser centered on each edge; feather is its diameter.
        // Only the inner half of the stroke intersects the patch. The two
        // edge passes multiply at corners; the untouched center stays opaque.
        const ramp=length=>Array.from({length},(_,i)=>{
            const t=feather>0?clamp(2*Math.min(i+.5,length-i-.5)/feather,0,1):1;
            return Math.floor(t*t*(3-2*t)*255+.5);
        });
        const horizontal=ramp(width),vertical=ramp(height);
        for(let y=0;y<height;y++) for(let x=0;x<width;x++){
            alpha[y*width+x] = Math.floor(horizontal[x]*vertical[y]/255);
        }
        return alpha;
    }
    function scaled(crop, scale, current=crop){
        const width=Math.max(1,Math.round(crop.width*scale)),height=Math.max(1,Math.round(crop.height*scale));
        return {x:Math.round(current.x+(current.width-width)/2),y:Math.round(current.y+(current.height-height)/2),width,height};
    }
    root.SmartCanvasModules = root.SmartCanvasModules || {};
    root.SmartCanvasModules.imageRepairGeometry = Object.freeze({selectionPresent,paintSelection,binarizeMask,rasterizeMask,featherAlpha,scaled});
})(typeof window==='undefined'?globalThis:window);
