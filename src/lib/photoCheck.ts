import jsQR from 'jsqr'

export interface PhotoInspectionResult {
  qrPayload: string | null
  qualityWarning: string | null
  width: number
  height: number
}

interface BarcodeDetectorLike {
  detect(source: ImageBitmapSource): Promise<{ rawValue?: string }[]>
}
interface BarcodeDetectorCtor {
  new (options?: { formats?: string[] }): BarcodeDetectorLike
}

async function loadImageSource(file: File): Promise<{
  source: CanvasImageSource
  width: number
  height: number
  cleanup: () => void
}> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(file)
      return { source: bmp, width: bmp.width, height: bmp.height, cleanup: () => bmp.close() }
    } catch {
      // fall through to HTMLImageElement
    }
  }
  const url = URL.createObjectURL(file)
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image()
    el.onload = () => resolve(el)
    el.onerror = () => reject(new Error('Could not decode image'))
    el.src = url
  })
  return {
    source: img,
    width: img.naturalWidth || img.width,
    height: img.naturalHeight || img.height,
    cleanup: () => URL.revokeObjectURL(url),
  }
}

async function tryBarcodeDetector(canvas: HTMLCanvasElement): Promise<string | null> {
  if (typeof window === 'undefined') return null
  const Ctor = (window as unknown as { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector
  if (!Ctor) return null
  try {
    const detector = new Ctor({ formats: ['qr_code'] })
    const results = await detector.detect(canvas)
    for (const r of results) {
      if (r.rawValue && r.rawValue.startsWith('AC1|')) return r.rawValue
    }
  } catch {
    // BarcodeDetector not supported for qr_code in this browser
  }
  return null
}

function analyzeImageData(data: Uint8ClampedArray, w: number, h: number): { meanLum: number; lapVar: number } {
  const gray = new Float32Array(w * h)
  let sumLum = 0
  for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
    const lum = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]
    gray[i] = lum
    sumLum += lum
  }
  const meanLum = sumLum / Math.max(1, gray.length)

  // Compute 4-neighbor Laplacian variance across interior pixels (stride 2 on large images for speed)
  const stride = Math.max(1, Math.floor(Math.min(w, h) / 400))
  let count = 0
  let sumLap = 0
  let sumLapSq = 0
  for (let y = 1; y < h - 1; y += stride) {
    const row = y * w
    for (let x = 1; x < w - 1; x += stride) {
      const idx = row + x
      const lap = 4 * gray[idx] - gray[idx - 1] - gray[idx + 1] - gray[idx - w] - gray[idx + w]
      sumLap += lap
      sumLapSq += lap * lap
      count++
    }
  }
  if (count === 0) return { meanLum, lapVar: 100 }
  const meanLap = sumLap / count
  const lapVar = Math.max(0, sumLapSq / count - meanLap * meanLap)
  return { meanLum, lapVar }
}

/**
 * Inspects a sign-in sheet photo before upload:
 * - checks resolution, lighting, and sharpness
 * - decodes any AttendClear QR payload (`AC1|...`) via BarcodeDetector or jsQR
 */
export async function inspectSheetPhoto(file: File): Promise<PhotoInspectionResult> {
  if (typeof document === 'undefined') {
    return { qrPayload: null, qualityWarning: null, width: 0, height: 0 }
  }
  let loaded: Awaited<ReturnType<typeof loadImageSource>> | null = null
  try {
    loaded = await loadImageSource(file)
    const { source, width: natW, height: natH } = loaded
    if (!natW || !natH) {
      return { qrPayload: null, qualityWarning: null, width: 0, height: 0 }
    }

    const scale = Math.min(1, 1200 / Math.max(natW, natH))
    const w = Math.max(1, Math.round(natW * scale))
    const h = Math.max(1, Math.round(natH * scale))

    const canvas = document.createElement('canvas')
    canvas.width = w
    canvas.height = h
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) {
      return { qrPayload: null, qualityWarning: null, width: natW, height: natH }
    }
    ctx.drawImage(source, 0, 0, w, h)
    const imgData = ctx.getImageData(0, 0, w, h)

    // 1. QR decode: BarcodeDetector first, then jsQR on scaled canvas
    let qrPayload = await tryBarcodeDetector(canvas)
    if (!qrPayload) {
      const found = jsQR(imgData.data, w, h, { inversionAttempts: 'attemptBoth' })
      if (found?.data && found.data.startsWith('AC1|')) {
        qrPayload = found.data
      }
    }

    // If the original photo is high-res and QR sits in the top-right header, try a native-res crop
    if (!qrPayload && Math.max(natW, natH) > 1200) {
      const cropW = Math.min(natW, Math.round(natW * 0.45))
      const cropH = Math.min(natH, Math.round(natH * 0.35))
      const cropCanvas = document.createElement('canvas')
      cropCanvas.width = Math.min(1000, cropW)
      cropCanvas.height = Math.min(1000, cropH)
      const cctx = cropCanvas.getContext('2d', { willReadFrequently: true })
      if (cctx) {
        cctx.drawImage(source, natW - cropW, 0, cropW, cropH, 0, 0, cropCanvas.width, cropCanvas.height)
        const cropData = cctx.getImageData(0, 0, cropCanvas.width, cropCanvas.height)
        const found = jsQR(cropData.data, cropCanvas.width, cropCanvas.height, { inversionAttempts: 'attemptBoth' })
        if (found?.data && found.data.startsWith('AC1|')) {
          qrPayload = found.data
        }
      }
    }

    // 2. Quality checks (avoid false-positive washed-out warning on crisp white paper sheets)
    let qualityWarning: string | null = null
    if (Math.min(natW, natH) < 480) {
      qualityWarning = 'This photo is too small or cropped. Move back so the whole sheet fits in the frame.'
    } else {
      const { meanLum, lapVar } = analyzeImageData(imgData.data, w, h)
      if (meanLum < 35 || (meanLum > 248 && !qrPayload && lapVar < 80)) {
        qualityWarning = 'This photo is too dark or washed out. Try better lighting.'
      } else if (lapVar < 45) {
        qualityWarning = 'This photo looks blurry. Hold steady and retake it.'
      }
    }

    return { qrPayload, qualityWarning, width: natW, height: natH }
  } catch {
    return { qrPayload: null, qualityWarning: null, width: 0, height: 0 }
  } finally {
    loaded?.cleanup()
  }
}
