package expo.modules.lainai.avatar

import kotlin.math.cos
import kotlin.math.sin
import kotlin.math.sqrt

// Just enough 3D math to pose Lain's skeleton the way three.js does (idle.ts, face.ts). Kept free
// of Android and Filament so the parity test runs on the JVM. Doubles throughout, like JS numbers.

data class Vec3(var x: Double = 0.0, var y: Double = 0.0, var z: Double = 0.0) {
  fun copy3() = Vec3(x, y, z)
  fun set(o: Vec3): Vec3 { x = o.x; y = o.y; z = o.z; return this }
  fun add(o: Vec3): Vec3 { x += o.x; y += o.y; z += o.z; return this }
  fun sub(o: Vec3): Vec3 { x -= o.x; y -= o.y; z -= o.z; return this }
  fun scale(k: Double): Vec3 { x *= k; y *= k; z *= k; return this }
  fun addScaled(o: Vec3, k: Double): Vec3 { x += o.x * k; y += o.y * k; z += o.z * k; return this }
  fun normalize(): Vec3 { val l = sqrt(x * x + y * y + z * z); if (l > 0) scale(1 / l); return this }
  /** three.js Vector3.applyQuaternion. */
  fun rotate(q: Quat): Vec3 {
    val tx = 2 * (q.y * z - q.z * y)
    val ty = 2 * (q.z * x - q.x * z)
    val tz = 2 * (q.x * y - q.y * x)
    val nx = x + q.w * tx + q.y * tz - q.z * ty
    val ny = y + q.w * ty + q.z * tx - q.x * tz
    val nz = z + q.w * tz + q.x * ty - q.y * tx
    x = nx; y = ny; z = nz
    return this
  }
}

data class Quat(var x: Double = 0.0, var y: Double = 0.0, var z: Double = 0.0, var w: Double = 1.0) {
  fun copy4() = Quat(x, y, z, w)
  fun set(o: Quat): Quat { x = o.x; y = o.y; z = o.z; w = o.w; return this }
  /** three.js invert(): the conjugate (unit quaternions). */
  fun invert(): Quat { x = -x; y = -y; z = -z; return this }
  /** this = this × b (three.js multiply). */
  fun multiply(b: Quat): Quat = multiplyQuats(this, b)
  /** this = a × this (three.js premultiply). */
  fun premultiply(a: Quat): Quat = multiplyQuats(a, this)
  private fun multiplyQuats(a: Quat, b: Quat): Quat {
    val nx = a.x * b.w + a.w * b.x + a.y * b.z - a.z * b.y
    val ny = a.y * b.w + a.w * b.y + a.z * b.x - a.x * b.z
    val nz = a.z * b.w + a.w * b.z + a.x * b.y - a.y * b.x
    val nw = a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z
    x = nx; y = ny; z = nz; w = nw
    return this
  }
  fun setAxisAngle(axis: Vec3, angle: Double): Quat {
    val s = sin(angle / 2)
    x = axis.x * s; y = axis.y * s; z = axis.z * s; w = cos(angle / 2)
    return this
  }
  /** three.js setFromEuler with order 'YXZ'. */
  fun setEulerYXZ(ex: Double, ey: Double, ez: Double): Quat {
    val c1 = cos(ex / 2); val c2 = cos(ey / 2); val c3 = cos(ez / 2)
    val s1 = sin(ex / 2); val s2 = sin(ey / 2); val s3 = sin(ez / 2)
    x = s1 * c2 * c3 + c1 * s2 * s3
    y = c1 * s2 * c3 - s1 * c2 * s3
    z = c1 * c2 * s3 - s1 * s2 * c3
    w = c1 * c2 * c3 + s1 * s2 * s3
    return this
  }
}

/** Column-major 4×4 affine matrix (like three.js and Filament). */
class Mat4(val m: DoubleArray = doubleArrayOf(1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0)) {
  companion object {
    fun compose(p: Vec3, q: Quat, s: Vec3): Mat4 {
      val x2 = q.x + q.x; val y2 = q.y + q.y; val z2 = q.z + q.z
      val xx = q.x * x2; val xy = q.x * y2; val xz = q.x * z2
      val yy = q.y * y2; val yz = q.y * z2; val zz = q.z * z2
      val wx = q.w * x2; val wy = q.w * y2; val wz = q.w * z2
      return Mat4(doubleArrayOf(
        (1 - (yy + zz)) * s.x, (xy + wz) * s.x, (xz - wy) * s.x, 0.0,
        (xy - wz) * s.y, (1 - (xx + zz)) * s.y, (yz + wx) * s.y, 0.0,
        (xz + wy) * s.z, (yz - wx) * s.z, (1 - (xx + yy)) * s.z, 0.0,
        p.x, p.y, p.z, 1.0,
      ))
    }
  }
  fun times(b: Mat4): Mat4 {
    val a = m; val r = DoubleArray(16)
    for (c in 0 until 4) for (row in 0 until 4) {
      var sum = 0.0
      for (k in 0 until 4) sum += a[k * 4 + row] * b.m[c * 4 + k]
      r[c * 4 + row] = sum
    }
    return Mat4(r)
  }
  fun apply(v: Vec3): Vec3 = Vec3(
    m[0] * v.x + m[4] * v.y + m[8] * v.z + m[12],
    m[1] * v.x + m[5] * v.y + m[9] * v.z + m[13],
    m[2] * v.x + m[6] * v.y + m[10] * v.z + m[14],
  )
  fun position() = Vec3(m[12], m[13], m[14])
  /** General 4×4 inverse (three.js Matrix4.invert). */
  fun inverse(): Mat4 {
    val te = m
    val n11 = te[0]; val n21 = te[1]; val n31 = te[2]; val n41 = te[3]
    val n12 = te[4]; val n22 = te[5]; val n32 = te[6]; val n42 = te[7]
    val n13 = te[8]; val n23 = te[9]; val n33 = te[10]; val n43 = te[11]
    val n14 = te[12]; val n24 = te[13]; val n34 = te[14]; val n44 = te[15]
    val t11 = n23 * n34 * n42 - n24 * n33 * n42 + n24 * n32 * n43 - n22 * n34 * n43 - n23 * n32 * n44 + n22 * n33 * n44
    val t12 = n14 * n33 * n42 - n13 * n34 * n42 - n14 * n32 * n43 + n12 * n34 * n43 + n13 * n32 * n44 - n12 * n33 * n44
    val t13 = n13 * n24 * n42 - n14 * n23 * n42 + n14 * n22 * n43 - n12 * n24 * n43 - n13 * n22 * n44 + n12 * n23 * n44
    val t14 = n14 * n23 * n32 - n13 * n24 * n32 - n14 * n22 * n33 + n12 * n24 * n33 + n13 * n22 * n34 - n12 * n23 * n34
    val det = n11 * t11 + n21 * t12 + n31 * t13 + n41 * t14
    if (det == 0.0) return Mat4(DoubleArray(16))
    val d = 1 / det
    val r = DoubleArray(16)
    r[0] = t11 * d
    r[1] = (n24 * n33 * n41 - n23 * n34 * n41 - n24 * n31 * n43 + n21 * n34 * n43 + n23 * n31 * n44 - n21 * n33 * n44) * d
    r[2] = (n22 * n34 * n41 - n24 * n32 * n41 + n24 * n31 * n42 - n21 * n34 * n42 - n22 * n31 * n44 + n21 * n32 * n44) * d
    r[3] = (n23 * n32 * n41 - n22 * n33 * n41 - n23 * n31 * n42 + n21 * n33 * n42 + n22 * n31 * n43 - n21 * n32 * n43) * d
    r[4] = t12 * d
    r[5] = (n13 * n34 * n41 - n14 * n33 * n41 + n14 * n31 * n43 - n11 * n34 * n43 - n13 * n31 * n44 + n11 * n33 * n44) * d
    r[6] = (n14 * n32 * n41 - n12 * n34 * n41 - n14 * n31 * n42 + n11 * n34 * n42 + n12 * n31 * n44 - n11 * n32 * n44) * d
    r[7] = (n12 * n33 * n41 - n13 * n32 * n41 + n13 * n31 * n42 - n11 * n33 * n42 - n12 * n31 * n43 + n11 * n32 * n43) * d
    r[8] = t13 * d
    r[9] = (n14 * n23 * n41 - n13 * n24 * n41 - n14 * n21 * n43 + n11 * n24 * n43 + n13 * n21 * n44 - n11 * n23 * n44) * d
    r[10] = (n12 * n24 * n41 - n14 * n22 * n41 + n14 * n21 * n42 - n11 * n24 * n42 - n12 * n21 * n44 + n11 * n22 * n44) * d
    r[11] = (n13 * n22 * n41 - n12 * n23 * n41 - n13 * n21 * n42 + n11 * n23 * n42 + n12 * n21 * n43 - n11 * n22 * n43) * d
    r[12] = t14 * d
    r[13] = (n13 * n24 * n31 - n14 * n23 * n31 + n14 * n21 * n33 - n11 * n24 * n33 - n13 * n21 * n34 + n11 * n23 * n34) * d
    r[14] = (n14 * n22 * n31 - n12 * n24 * n31 - n14 * n21 * n32 + n11 * n24 * n32 + n12 * n21 * n34 - n11 * n22 * n34) * d
    r[15] = (n12 * n23 * n31 - n13 * n22 * n31 + n13 * n21 * n32 - n11 * n23 * n32 - n12 * n21 * n33 + n11 * n22 * n33) * d
    return Mat4(r)
  }
}

/** mulberry32, identical to tests/avatar-golden.ts `seeded`. */
fun seededRandom(seed: Int): () -> Double {
  var a = seed
  return {
    a += 0x6d2b79f5
    var t = a
    t = (t xor (t ushr 15)) * (t or 1)
    t = t xor (t + (t xor (t ushr 7)) * (t or 61))
    ((t xor (t ushr 14)).toLong() and 0xffffffffL).toDouble() / 4294967296.0
  }
}
