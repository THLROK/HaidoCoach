import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
const hooks=registerHooks({resolve(spec,context,next){
  return spec==='electron'?{shortCircuit:true,url:'data:text/javascript,export const BrowserWindow=null,screen=null'}:next(spec,context);
}});
const {computeCardTopBounds,isPointInCardBody}=await import('../src/overlay-manager.js');
hooks.deregister();
test('4K + 2K at different scaling, no reading a coordinate on the adjacent screen',()=>{
  for(const dpi of [1,1.25,1.5,1.75,2])for (const [x,y,width,height] of [
    [0,0,3840,2160], [3840,352,2560,1440], [-3840,-352,3840,2160],
  ]){
    const winPhys={x,y,width,height};
    const bounds={x:Math.round(x/dpi),y:Math.round(y/dpi),width:Math.round(width/dpi),height:Math.round(height/dpi)};
    const screenApi={
      screenToDipPoint(p) {
        assert.ok(p.x>=x && p.x<x+width && p.y>=y && p.y<y+height);
        return {x:Math.round(p.x/dpi),y:Math.round(p.y/dpi)};
      },
      getDisplayMatching(rect){
        assert.ok(Math.abs(rect.width-bounds.width)<=1 && Math.abs(rect.height-bounds.height)<=1);
        return {bounds};
      },
    };
    for(const slots of [[.309,.5,.691],[.21,.403,.597,.79]]){
      for(const pos of slots){
        const card={centerX:Math.round(width*pos),titleY:Math.round(height*.401)};
        const b=computeCardTopBounds({card,winPhys,layoutCount:slots.length,screenApi});
        assert.ok(Math.abs(b.x + b.width/2 - (x+card.centerX)/dpi)<=1);
        assert.ok(b.y>=bounds.y && b.y+b.height<=b.cardTopDipY-8);
        assert.equal(isPointInCardBody(x+card.centerX,y+height*.4,card,winPhys,slots.length),true);
        assert.equal(isPointInCardBody(x+width+100,y+height*.4,card,winPhys,slots.length),false);
      }
    }
  }
});
