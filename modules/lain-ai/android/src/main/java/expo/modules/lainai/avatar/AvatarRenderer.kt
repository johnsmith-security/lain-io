package expo.modules.lainai.avatar

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.Choreographer
import android.view.Surface
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.view.TextureView
import com.google.android.filament.Camera
import com.google.android.filament.Colors
import com.google.android.filament.ColorGrading
import com.google.android.filament.Engine
import com.google.android.filament.EntityManager
import com.google.android.filament.IndirectLight
import com.google.android.filament.LightManager
import com.google.android.filament.Renderer
import com.google.android.filament.Scene
import com.google.android.filament.SwapChain
import com.google.android.filament.SwapChainFlags
import com.google.android.filament.ToneMapper
import com.google.android.filament.View
import com.google.android.filament.Viewport
import com.google.android.filament.android.UiHelper
import com.google.android.filament.gltfio.AssetLoader
import com.google.android.filament.gltfio.FilamentAsset
import com.google.android.filament.gltfio.ResourceLoader
import com.google.android.filament.gltfio.UbershaderProvider
import com.google.android.filament.utils.Utils
import org.json.JSONObject
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.atan
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.sin
import kotlin.math.tan

private const val TAG = "LainAvatar"

/**
 * One Filament engine for the process, shared by every avatar (overlay, wallpaper, widget, the
 * in-app view). Filament isn't thread-safe: everything here runs on the main thread.
 */
internal object Filament {
  private var refs = 0
  var engine: Engine? = null; private set
  lateinit var materials: UbershaderProvider; private set
  lateinit var loader: AssetLoader; private set
  private var glb: ByteArray? = null
  private var rig: RigConfig? = null

  fun acquire(): Engine {
    check(Looper.myLooper() == Looper.getMainLooper()) { "Filament runs on the main thread" }
    if (engine == null) {
      Utils.init()
      val e = Engine.Builder().backend(Engine.Backend.OPENGL).build()
      materials = UbershaderProvider(e)
      loader = AssetLoader(e, materials, EntityManager.get())
      engine = e
    }
    refs++
    return engine!!
  }

  fun release() {
    if (--refs > 0) return
    val e = engine ?: return
    loader.destroy()
    materials.destroyMaterials()
    materials.destroy()
    e.destroy()
    engine = null
  }

  fun glb(context: Context): ByteArray = glb ?: context.assets.open("lain-native.glb").use { it.readBytes() }.also { glb = it }
  fun rig(context: Context): RigConfig = rig ?: RigConfig(JSONObject(context.assets.open("rig.json").use { it.readBytes().toString(Charsets.UTF_8) })).also { rig = it }

  fun direct(bytes: ByteArray): ByteBuffer = ByteBuffer.allocateDirect(bytes.size).order(ByteOrder.nativeOrder()).put(bytes).also { it.flip() }
}

/**
 * How she is framed. FULL: her whole body (the app's framing). BUST: head and shoulders.
 * [shiftX]/[shiftY] move her on screen (−1…1, a fraction of the half-width/half-height), so
 * the wallpaper can stand her low and to one side.
 */
data class Framing(val bust: Boolean = false, val shiftX: Double = 0.0, val shiftY: Double = 0.0, val zoom: Double = 1.0, val span: Double = 0.24)

/**
 * Lain rendered natively with Filament, posed by the ports of idle.ts and face.ts, driven by
 * [AvatarFeed]. Attach it to a SurfaceView, TextureView or SurfaceHolder (the wallpaper).
 */
class AvatarRenderer(private val context: Context, framing: Framing = Framing(), private val transparent: Boolean = false, look: AvatarLook? = null) {
  private val engine = Filament.acquire()
  private val renderer: Renderer = engine.createRenderer()
  private val scene: Scene = engine.createScene()
  private val view: View = engine.createView()
  private val cameraEntity = EntityManager.get().create()
  private val camera: Camera = engine.createCamera(cameraEntity)
  private val resources = ResourceLoader(engine)
  private val asset: FilamentAsset
  private var grid: FilamentAsset? = null
  private val lights = IntArray(3) { EntityManager.get().create() }
  private var indirect: IndirectLight? = null
  private val ui = UiHelper(UiHelper.ContextErrorPolicy.DONT_CHECK)
  private var swapChain: SwapChain? = null
  private var width = 1
  private var height = 1

  private val rig = Filament.rig(context)
  private val skeleton = Skeleton.fromGlb(Filament.glb(context))
  private val idle: Idle
  private val jaw: ((Double) -> Unit)?
  private val lips: ((Double, Double) -> Unit)?
  private val mouth = MouthSmoother(rig)
  private val entityOf: Map<Int, Int>
  private val local = FloatArray(16)

  // Fitting (AvatarScene.fitCamera): model scale and the fitted bounds.
  private var scale = 1.0
  private var center = Vec3()
  private var fittedHeight = 1.0
  private var spinRadius = 1.0
  private var minY = 0.0
  private var headY = 0.0
  private var cameraDistance = 7.0
  /** How far she stands to the side (model units), from Framing.shiftX. */
  private var sideways = 0.0

  var framing: Framing = framing
    set(value) { field = value; fitCamera() }
  /** Turn about her vertical axis (radians): drag to spin, wallpaper parallax. */
  var yaw = 0.0
  /** Frames per second at most (the wallpaper idles at 20). */
  var maxFps = 60
  var look: AvatarLook = look ?: AvatarLook.load(context)
    set(value) { field = value; applyLook() }
  /** Called once the first frame is on screen. */
  var onFirstFrame: (() -> Unit)? = null

  private val choreographer = Choreographer.getInstance()
  private var running = false
  private var destroyed = false
  private val startNanos = System.nanoTime()
  private var lastFrameNanos = 0L
  private var lastT = -1.0
  private var drewFirst = false
  private val unsubscribe: () -> Unit

  init {
    asset = Filament.loader.createAsset(Filament.direct(Filament.glb(context))) ?: error("Filament could not read lain.glb")
    resources.loadResources(asset)
    asset.releaseSourceData()
    scene.addEntities(asset.entities)

    idle = Idle(skeleton, rig)
    jaw = jawRig(skeleton, rig)
    lips = lipRig(skeleton, rig)
    if (jaw == null) Log.w(TAG, "no jaw bone (下顎)")
    if (lips == null) Log.w(TAG, "lip bones missing")
    entityOf = skeleton.driven.associateWith { asset.getFirstEntityByName(skeleton.names[it]) }.filterValues { it != 0 }
    if (entityOf.size < skeleton.driven.size) Log.w(TAG, "only ${entityOf.size}/${skeleton.driven.size} driven bones found in Filament")

    measure()
    view.scene = scene
    view.camera = camera
    // three.js renders without tone mapping; keep Filament's colours the same.
    view.colorGrading = ColorGrading.Builder().toneMapper(ToneMapper.Linear()).build(engine)
    view.isPostProcessingEnabled = true
    view.antiAliasing = View.AntiAliasing.FXAA
    if (transparent) view.blendMode = View.BlendMode.TRANSLUCENT
    // Exposure 1: a light's intensity is used as is, like three.js's physically correct lights.
    camera.setExposure(1f, 1.2f, 100f)
    applyLook()

    unsubscribe = AvatarFeed.onPoke { idle.notice(lastT.coerceAtLeast(0.0)) }

    ui.isOpaque = !transparent
    ui.renderCallback = object : UiHelper.RendererCallback {
      override fun onNativeWindowChanged(surface: Surface) {
        swapChain?.let { engine.destroySwapChain(it) }
        swapChain = engine.createSwapChain(surface, ui.swapChainFlags)
      }
      override fun onDetachedFromSurface() {
        swapChain?.let { engine.destroySwapChain(it); engine.flushAndWait() }
        swapChain = null
      }
      override fun onResized(w: Int, h: Int) {
        width = max(1, w); height = max(1, h)
        Log.i(TAG, "surface ${w}×${h}")
        view.viewport = Viewport(0, 0, width, height)
        fitCamera()
      }
    }
  }

  fun attach(target: SurfaceView) { ui.attachTo(target); resume() }
  fun attach(target: TextureView) { ui.attachTo(target); resume() }
  fun attach(target: SurfaceHolder) { ui.attachTo(target); resume() }

  fun resume() {
    if (running || destroyed) return
    running = true
    choreographer.postFrameCallback(frame)
  }

  fun pause() {
    running = false
    choreographer.removeFrameCallback(frame)
  }

  fun destroy() {
    if (destroyed) return
    pause()
    destroyed = true
    unsubscribe()
    ui.detach()
    swapChain?.let { engine.destroySwapChain(it) }
    swapChain = null
    engine.flushAndWait()
    scene.removeEntities(asset.entities)
    Filament.loader.destroyAsset(asset)
    grid?.let { scene.removeEntities(it.entities); Filament.loader.destroyAsset(it) }
    resources.destroy()
    lights.forEach { engine.destroyEntity(it); EntityManager.get().destroy(it) }
    indirect?.let { engine.destroyIndirectLight(it) }
    engine.destroyRenderer(renderer)
    engine.destroyView(view)
    engine.destroyScene(scene)
    engine.destroyCameraComponent(cameraEntity)
    EntityManager.get().destroy(cameraEntity)
    Filament.release()
  }

  private val frame = object : Choreographer.FrameCallback {
    override fun doFrame(frameTimeNanos: Long) {
      if (!running) return
      choreographer.postFrameCallback(this)
      // Cap the frame rate (with a little slack so 30 on a 60 Hz screen isn't 20).
      val minGap = 1_000_000_000L / maxFps - 4_000_000L
      if (frameTimeNanos - lastFrameNanos < minGap) return
      lastFrameNanos = frameTimeNanos
      drawFrame(frameTimeNanos)
    }
  }

  /** Poses her for time [t] (seconds) and draws, if a surface is ready. */
  private fun drawFrame(frameTimeNanos: Long) {
    val t = (frameTimeNanos - startNanos) / 1e9
    pose(t, System.currentTimeMillis().toDouble())
    val chain = swapChain ?: return
    if (!ui.isReadyToRender) return
    if (renderer.beginFrame(chain, frameTimeNanos)) {
      renderer.render(view)
      renderer.endFrame()
      if (!drewFirst) { drewFirst = true; onFirstFrame?.let { Handler(Looper.getMainLooper()).post(it) } }
    }
  }

  /** Advances the animation to [t] and writes the pose into Filament. */
  fun pose(t: Double, nowMs: Double, activity: AvatarActivity = AvatarFeed.activity, heardOpen: Double? = AvatarFeed.mouth.sample(nowMs), heardShape: Double? = AvatarFeed.mouth.sampleShape(nowMs)) {
    val dt = if (lastT < 0) 1.0 / 60 else (t - lastT).coerceIn(1e-4, 0.1)
    lastT = t
    val speaking = activity == AvatarActivity.SPEAKING
    // The system voice has no track: then she moves her mouth on a timer while speaking (as in the app).
    val target = heardOpen ?: if (speaking) max(0.0, 0.35 + 0.45 * sin(t * 11) * sin(t * 7.3)) else 0.0
    val shapeTarget = heardShape ?: if (speaking) 0.55 * sin(t * 4.7) * sin(t * 1.9 + 1) else 0.0
    mouth.step(target, shapeTarget, dt)
    jaw?.invoke(mouth.open)
    lips?.invoke(mouth.open, mouth.shape)
    idle.update(t, activity, mouth.open)

    val tm = engine.transformManager
    for ((index, entity) in entityOf) {
      val m = skeleton.local(index).m
      for (k in 0 until 16) local[k] = m[k].toFloat()
      tm.setTransform(tm.getInstance(entity), local)
    }
    tm.setTransform(tm.getInstance(asset.root), rootMatrix())
    asset.instance.animator.updateBoneMatrices()
  }

  /** The avatar group's spin × the model's fit (AvatarScene: scale 2.5 / largest side, centred). */
  private fun rootMatrix(): FloatArray {
    val fit = Mat4.compose(Vec3(-center.x * scale, -center.y * scale, -center.z * scale), Quat(), Vec3(scale, scale, scale))
    val spin = Mat4.compose(Vec3(sideways, 0.0, 0.0), Quat().setAxisAngle(Vec3(0.0, 1.0, 0.0), yaw), Vec3(1.0, 1.0, 1.0))
    return spin.times(fit).m.map { it.toFloat() }.toFloatArray()
  }

  private fun measure() {
    val box = asset.boundingBox
    val c = box.center; val h = box.halfExtent
    val size = Vec3(h[0] * 2.0, h[1] * 2.0, h[2] * 2.0)
    center = Vec3(c[0].toDouble(), c[1].toDouble(), c[2].toDouble())
    scale = 2.5 / max(size.x, max(size.y, size.z)).coerceAtLeast(1e-6)
    fittedHeight = size.y * scale
    spinRadius = hypot(size.x * scale / 2, size.z * scale / 2)
    minY = (c[1] - h[1] - center.y) * scale
    val head = skeleton.index("頭")
    headY = if (head >= 0) (skeleton.world(head).position().y - center.y) * scale else fittedHeight * 0.38
  }

  private fun fitCamera() {
    val aspect = width.toDouble() / height
    val fov = 32.0
    val vertical = Math.toRadians(fov)
    val horizontal = 2 * atan(tan(vertical / 2) * aspect)
    val f = framing
    val (targetY, distance) = if (f.bust) {
      // From just above her head down [span] of her height (0.24: head and shoulders, 0.45: to the waist).
      val frameHeight = fittedHeight * f.span / f.zoom
      val y = headY + fittedHeight * 0.085 - frameHeight / 2
      y to (max((frameHeight / 2) / tan(vertical / 2), (frameHeight * 0.55) / tan(horizontal / 2)) + spinRadius * 0.3)
    } else if (aspect < 0.8) {
      // A tall screen (the wallpaper): fit her height; she only turns a little there.
      0.0 to (((fittedHeight / 2) / tan(vertical / 2) * 1.08 + spinRadius * 0.5) / f.zoom)
    } else {
      0.0 to ((max((fittedHeight / 2) / tan(vertical / 2), spinRadius / tan(horizontal / 2)) * 1.08 + spinRadius) / f.zoom)
    }
    cameraDistance = distance
    camera.setProjection(fov, aspect, max(distance - spinRadius * 3, 0.01), distance + spinRadius * 8, Camera.Fov.VERTICAL)
    camera.lookAt(0.0, targetY, distance, 0.0, targetY, 0.0, 0.0, 1.0, 0.0)
    // Up/down: shift the image (Filament moves it opposite to the shift). Sideways: move her in the
    // scene by that fraction of the half-width at her distance (a sideways shift didn't show).
    camera.setShift(0.0, -f.shiftY)
    sideways = f.shiftX * distance * tan(horizontal / 2)
    applyFog()
  }

  /** Fog behind her, as in the app (Fog 7–14 with the camera about 6 away): it fades the far grid only. */
  private fun applyFog() {
    if (transparent) return
    val clear = hexLinear(look.clear)
    view.fogOptions = View.FogOptions().apply {
      enabled = true
      distance = (cameraDistance + spinRadius).toFloat()
      density = 0.3f
      maximumOpacity = 1f
      heightFalloff = 0f
      color = clear
    }
  }

  private fun applyLook() {
    val l = look
    val wired = l.style == "wired"
    // Background: the theme's panel colour (or nothing, for a widget picture).
    val clear = hexLinear(l.clear)
    renderer.clearOptions = Renderer.ClearOptions().apply {
      clearColor = if (transparent) doubleArrayOf(0.0, 0.0, 0.0, 0.0) else doubleArrayOf(clear[0].toDouble(), clear[1].toDouble(), clear[2].toDouble(), 1.0)
      this.clear = true
    }

    // Materials: the vaporwave palette by material name (rig.json).
    for (mi in asset.instance.materialInstances) {
      val hex = rig.colorFor(mi.name ?: "") ?: continue
      val c = hexRgb(hex)
      mi.setParameter("baseColorFactor", Colors.RgbaType.SRGB, c[0], c[1], c[2], 1f)
    }

    // Lights (AvatarScene): hemisphere, key (pink, cyan for the Wired), cyan fill, cyan rim.
    lights.forEach { scene.removeEntity(it); if (engine.lightManager.hasComponent(it)) engine.destroyEntity(it) }
    val key = hexLinear(if (wired) l.cyan else l.pink)
    val cyan = hexLinear(l.cyan)
    LightManager.Builder(LightManager.Type.DIRECTIONAL).color(key[0], key[1], key[2]).intensity(3.2f).direction(3f, -5f, -5f).castShadows(false).build(engine, lights[0])
    LightManager.Builder(LightManager.Type.DIRECTIONAL).color(cyan[0], cyan[1], cyan[2]).intensity(1.8f).direction(-3f, -1f, -4f).castShadows(false).build(engine, lights[1])
    LightManager.Builder(LightManager.Type.POINT).color(cyan[0], cyan[1], cyan[2]).intensityCandela(15f).falloff(12f).position(3f, 2f, -2f).castShadows(false).build(engine, lights[2])
    lights.forEach { scene.addEntity(it) }
    indirect?.let { scene.indirectLight = null; engine.destroyIndirectLight(it) }
    val sky = hexLinear("#e9d5ff"); val ground = hexLinear("#24143a")
    indirect = IndirectLight.Builder()
      .irradiance(1, floatArrayOf((sky[0] + ground[0]) / 2, (sky[1] + ground[1]) / 2, (sky[2] + ground[2]) / 2))
      .intensity(2.1f)
      .build(engine)
      .also { scene.indirectLight = it }

    // The floor grid and fog, as in the app (not on transparent pictures).
    grid?.let { scene.removeEntities(it.entities); Filament.loader.destroyAsset(it) }
    grid = null
    if (!transparent) {
      grid = Filament.loader.createAsset(gridGlb(12.0, 24, l.lineStrong, l.line))?.also { g ->
        ResourceLoader(engine).apply { loadResources(g); destroy() }
        g.releaseSourceData()
        val tm = engine.transformManager
        tm.setTransform(tm.getInstance(g.root), Mat4.compose(Vec3(0.0, minY - 0.04, 0.0), Quat(), Vec3(1.0, 1.0, 1.0)).m.map { it.toFloat() }.toFloatArray())
        scene.addEntities(g.entities)
      }
      applyFog()
    }
  }

  /**
   * Draws one picture into an offscreen buffer and returns it as ARGB pixels (for the widget).
   * Uses the given pose instead of the live feed.
   */
  fun snapshot(w: Int, h: Int, t: Double, activity: AvatarActivity, open: Double, shape: Double, done: (IntArray) -> Unit) {
    val chain = engine.createSwapChain(w, h, SwapChainFlags.CONFIG_READABLE or SwapChainFlags.CONFIG_TRANSPARENT)
    width = w; height = h
    view.viewport = Viewport(0, 0, w, h)
    fitCamera()
    // Let her settle into the state for a moment, then hold the mouth where asked.
    var time = t
    repeat(40) { pose(time, 0.0, activity, open, shape); time += 1.0 / 30 }
    val buffer = ByteBuffer.allocateDirect(w * h * 4)
    val main = Handler(Looper.getMainLooper())
    if (renderer.beginFrame(chain, 0)) {
      renderer.render(view)
      renderer.readPixels(0, 0, w, h, com.google.android.filament.Texture.PixelBufferDescriptor(
        buffer, com.google.android.filament.Texture.Format.RGBA, com.google.android.filament.Texture.Type.UBYTE, 1, 0, 0, w, main,
      ) {
        buffer.rewind()
        val pixels = IntArray(w * h)
        // Filament returns rows top-down here; RGBA → ARGB.
        for (y in 0 until h) for (x in 0 until w) {
          val r = buffer.get().toInt() and 0xff; val g = buffer.get().toInt() and 0xff
          val b = buffer.get().toInt() and 0xff; val a = buffer.get().toInt() and 0xff
          pixels[y * w + x] = (a shl 24) or (r shl 16) or (g shl 8) or b
        }
        engine.destroySwapChain(chain)
        done(pixels)
      })
      renderer.endFrame()
    } else {
      engine.destroySwapChain(chain)
      done(IntArray(w * h))
    }
  }
}
