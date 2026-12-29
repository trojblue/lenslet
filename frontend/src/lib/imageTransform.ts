export type Point = {
  x: number
  y: number
}

export type Size = {
  width: number
  height: number
}

export type ImageTransform = {
  base: number
  scale: number
  tx: number
  ty: number
}

export type ImageTransformClampOptions = {
  panSlack?: 'always' | 'zoomed'
  maxScale?: number
}

export const MIN_IMAGE_SCALE = 0.05

export type ViewerZoom = { percent: number; min: number; max: number; actual: boolean }

// Keep 8× fit available. Larger originals can require more to reach 100%.
export function maxImageScale(base: number): number {
  return Math.max(8, 1 / base)
}

// Scale limits are relative to fit. The toolbar displays actual pixel scale.
export function viewerZoom(base: number, scale: number, actual = false): ViewerZoom {
  const percent = (factor: number) => Math.max(1, Math.round(base * factor * 100))
  return { percent: percent(scale), min: percent(MIN_IMAGE_SCALE), max: percent(maxImageScale(base)), actual }
}

function isUnity(scale: number): boolean {
  return Math.abs(scale - 1) < 1e-10
}

// A wheel, pinch or key step can land back at 1:1. A small image that
// already fits at native size should still follow the window when resized.
export function zoomedToActualSize({ base, scale }: ImageTransform): boolean {
  return scale > 1 && isUnity(base * scale)
}

// At actual size a half-pixel translation blends adjacent source pixels.
// Keep the original offsets for gesture math and align only the painted origin.
export function imageTransformStyle(
  { base, scale, tx, ty }: ImageTransform,
  pixelRatio = typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1,
): string {
  const zoom = base * scale
  const native = isUnity(zoom) || isUnity(zoom * pixelRatio)
  const align = (offset: number) => native ? Math.round(offset * pixelRatio) / pixelRatio : offset
  return `translate(${align(tx)}px, ${align(ty)}px) scale(${zoom})`
}

function isPositiveFinite(value: number): boolean {
  return Number.isFinite(value) && value > 0
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

export function clampImageScale(value: number, base: number, options?: ImageTransformClampOptions): number {
  if (!Number.isFinite(value)) return 1
  // Keep fractional wheel steps reversible and 1 / base exact.
  if (isUnity(value)) return 1
  return clamp(value, MIN_IMAGE_SCALE, options?.maxScale ?? maxImageScale(base))
}

export function computeImagePanSlack(containerSize: number, renderedSize: number): number {
  if (!isPositiveFinite(containerSize) || !isPositiveFinite(renderedSize)) return 0
  return Math.min(96, Math.max(48, containerSize * 0.10), renderedSize * 0.25)
}

function clampImageOffset(
  containerSize: number,
  renderedSize: number,
  offset: number,
  scale: number,
  panSlack: ImageTransformClampOptions['panSlack'],
): number {
  const centered = (containerSize - renderedSize) / 2
  let slack = panSlack ? computeImagePanSlack(containerSize, renderedSize) : 0
  if (panSlack === 'zoomed') {
    // Each edge can move as far as it has grown from fit. This brings the
    // image back to center continuously, even for fractional wheel steps.
    const growth = renderedSize - renderedSize / scale
    slack = Math.min(slack, Math.max(0, growth / 2))
  }
  const limit = Math.max(0, -centered) + slack
  return clamp(offset, centered - limit, centered + limit)
}

export function fitImageToContainer(container: Size, image: Size): ImageTransform {
  if (
    !isPositiveFinite(container.width)
    || !isPositiveFinite(container.height)
    || !isPositiveFinite(image.width)
    || !isPositiveFinite(image.height)
  ) {
    return { base: 1, scale: 1, tx: 0, ty: 0 }
  }

  const base = Math.min(1, container.width / image.width, container.height / image.height)
  const renderedWidth = image.width * base
  const renderedHeight = image.height * base
  return {
    base,
    scale: 1,
    tx: (container.width - renderedWidth) / 2,
    ty: (container.height - renderedHeight) / 2,
  }
}

export function clampImageTransform(
  container: Size,
  image: Size,
  transform: ImageTransform,
  options?: ImageTransformClampOptions,
): ImageTransform {
  const base = isPositiveFinite(transform.base) ? transform.base : 1
  const scale = clampImageScale(transform.scale, base, options)
  const renderedWidth = image.width * base * scale
  const renderedHeight = image.height * base * scale

  if (
    !isPositiveFinite(container.width)
    || !isPositiveFinite(container.height)
    || !isPositiveFinite(image.width)
    || !isPositiveFinite(image.height)
    || !isPositiveFinite(renderedWidth)
    || !isPositiveFinite(renderedHeight)
  ) {
    return { base, scale, tx: transform.tx, ty: transform.ty }
  }

  const tx = clampImageOffset(container.width, renderedWidth, transform.tx, scale, options?.panSlack)
  const ty = clampImageOffset(container.height, renderedHeight, transform.ty, scale, options?.panSlack)

  return { base, scale, tx, ty }
}

export function zoomImageTransformAroundPoint(params: {
  container: Size
  image: Size
  transform: ImageTransform
  point: Point
  nextScale: number
  clampOptions?: ImageTransformClampOptions
}): ImageTransform {
  const currentScale = clampImageScale(params.transform.scale, params.transform.base, params.clampOptions)
  const nextScale = clampImageScale(params.nextScale, params.transform.base, params.clampOptions)
  if (nextScale === currentScale) {
    return clampImageTransform(params.container, params.image, {
      ...params.transform,
      scale: currentScale,
    }, params.clampOptions)
  }

  const ratio = nextScale / currentScale
  return clampImageTransform(params.container, params.image, {
    ...params.transform,
    scale: nextScale,
    tx: params.point.x - ratio * (params.point.x - params.transform.tx),
    ty: params.point.y - ratio * (params.point.y - params.transform.ty),
  }, params.clampOptions)
}

export function panImageTransform(params: {
  container: Size
  image: Size
  transform: ImageTransform
  dx: number
  dy: number
  clampOptions?: ImageTransformClampOptions
}): ImageTransform {
  return clampImageTransform(params.container, params.image, {
    ...params.transform,
    tx: params.transform.tx + params.dx,
    ty: params.transform.ty + params.dy,
  }, params.clampOptions)
}

export function captureNormalizedImageCenter(params: {
  container: Size
  image: Size
  transform: ImageTransform
}): Point {
  const effectiveScale = params.transform.base * params.transform.scale
  if (
    !isPositiveFinite(params.container.width)
    || !isPositiveFinite(params.container.height)
    || !isPositiveFinite(params.image.width)
    || !isPositiveFinite(params.image.height)
    || !isPositiveFinite(effectiveScale)
  ) {
    return { x: 0.5, y: 0.5 }
  }

  return {
    x: clamp(
      ((params.container.width / 2) - params.transform.tx) / (params.image.width * effectiveScale),
      0,
      1,
    ),
    y: clamp(
      ((params.container.height / 2) - params.transform.ty) / (params.image.height * effectiveScale),
      0,
      1,
    ),
  }
}

export function restoreImageTransformForCenter(params: {
  container: Size
  image: Size
  center: Point
  scale: number | 'actual'
  clampOptions?: ImageTransformClampOptions
}): ImageTransform {
  const fit = fitImageToContainer(params.container, params.image)
  const scale = params.scale === 'actual' ? 1 / fit.base : clampImageScale(params.scale, fit.base, params.clampOptions)
  const tx = (params.container.width / 2) - (clamp(params.center.x, 0, 1) * params.image.width * fit.base * scale)
  const ty = (params.container.height / 2) - (clamp(params.center.y, 0, 1) * params.image.height * fit.base * scale)
  return clampImageTransform(params.container, params.image, {
    base: fit.base,
    scale,
    tx,
    ty,
  }, params.clampOptions)
}
