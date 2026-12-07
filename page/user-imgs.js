// 详情里的用户图片缩略图：只渲染 hash 对应的缩略图，点开才由共享灯箱取大图。
// 文件是内容寻址的，接口按 hash 只读放行；取不到（附件被清理/不是图片）就退回占位。
window.AACTA = window.AACTA || {};
AACTA.UserImgs = {
  name: 'aa-user-imgs',
  template: `
    <div class="user-imgs" @click.stop>
      <figure v-for="(im, i) in images" :key="im.hash + '-' + i" class="user-img" :title="im.name || '图片'">
        <img v-if="!bad[im.hash]" :src="urlOf(im)" :alt="im.name || '图片'" loading="lazy" decoding="async"
          @error="bad[im.hash] = true" @click.stop="open(im)">
        <span v-else class="user-img-bad">[图片不可用]</span>
      </figure>
    </div>
  `,
  props: { images: { type: Array, default: () => [] } },
  setup(props) {
    const bad = Vue.reactive({});
    const urlOf = (im) => '/api/attachment?hash=' + encodeURIComponent(im.hash);
    const open = (im) => openImageViewer(urlOf(im), im.name || '图片');
    return { bad, urlOf, open };
  },
};
