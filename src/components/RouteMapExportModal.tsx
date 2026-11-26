import { useEffect, useMemo, useRef, useState } from 'react';
import type MapView from '@arcgis/core/views/MapView.js';
import { useToast } from './ToastContext';
import { Download, Loader2, X } from 'lucide-react';
import { saveAs } from 'file-saver';
import type { SymbolUnion } from '@arcgis/core/symbols/types.js';
import { useAuth } from '../auth/AuthContext';
import { appConfig } from '../config/appConfig';
import { resolveLayerPointSymbol } from '../lib/layerSymbols';
import { symbolPreviewImage } from '../lib/symbolImages';
import type { FacilityRecord, LonLat, MinefieldRecord, RouteRecord } from '../types';
import {
  a4Page,
  allElementsVisible,
  clampRect,
  DEFAULT_INSET_SCALE,
  defaultLayout,
  fitScaleBarRect,
  INSET_SCALE_OPTIONS,
  MAIN_SCALE_OPTIONS,
  mapFrame,
  scaleLabel,
  type Orientation,
  type PrintElementId,
  type PrintLayout,
  type RectMm,
} from '../lib/printLayout';
import { jpegToPdf } from '../lib/printPdf';
import { loadSvgImage } from '../lib/svgImage';
import { loadSignatureImage } from '../lib/signatures';
import {
  addSettlementsLayer,
  applyViewScale,
  autoScaleFor,
  createSheetView,
  geometryCenter,
  waitForViewIdle,
} from '../lib/printMap';
import { drawSheet } from '../lib/printDraw';
import type { SheetTexts } from '../lib/printDraw';

interface RouteMapExportModalProps {
  route: RouteRecord;
  facility: FacilityRecord | undefined;
  minefield: MinefieldRecord | undefined;
  onClose: () => void;
  /**
   * Тип об'єкта на аркуші: ділянка розмінування або централізований майданчик
   * знищення (CDS). Впливає лише на підпис під шапкою.
   */
  siteKind?: 'minefield' | 'cdsSite';
}

/** Пікселів на міліметр для попереднього перегляду (96 dpi). */
const PREVIEW_PX_PER_MM = 96 / 25.4;
/** Роздільна здатність PDF-аркуша. */
const EXPORT_DPI = 300;

export function RouteMapExportModal({
  route,
  facility,
  minefield,
  onClose,
  siteKind = 'minefield',
}: RouteMapExportModalProps) {
  const { notify } = useToast();
  const { session } = useAuth();
  const token = session?.token ?? null;

  const [orientation, setOrientation] = useState<Orientation>('landscape');
  const page = useMemo(() => a4Page(orientation), [orientation]);
  const frame = useMemo(() => mapFrame(page), [page]);

  // Розміри аркуша в пікселях попереднього перегляду (96 dpi)
  const designW = Math.round(page.widthMm * PREVIEW_PX_PER_MM);
  const designH = Math.round(page.heightMm * PREVIEW_PX_PER_MM);

  // Стан режиму взаємодії: переміщення вмісту карт чи переміщення елементів аркуша
  const [mapPanEnabled, setMapPanEnabled] = useState(true);
  const [layout, setLayout] = useState<PrintLayout>(() => defaultLayout(page));
  const [draggingId, setDraggingId] = useState<PrintElementId | null>(null);
  const [hoveredId, setHoveredId] = useState<PrintElementId | null>(null);
  const dragStartRef = useRef<{
    id: PrintElementId;
    startX: number;
    startY: number;
    initialRect: RectMm;
  } | null>(null);

  const facilityPoint = useMemo<LonLat>(
    () => facility?.location ?? route.geometry[route.geometry.length - 1] ?? ([31.0, 49.3] as LonLat),
    [facility, route.geometry],
  );

  // Умовні позначення точок беремо з шарів карти маршрутів: медичний заклад —
  // з шару закладів, початкова точка — з шару «Точки початку евакуації».
  // Якщо символ не вдалося визначити, лишаються стандартні позначки.
  const facilityAttributes = useMemo<Record<string, unknown>>(() => facility?.attributes ?? {}, [facility]);
  const [facilitySymbol, setFacilitySymbol] = useState<SymbolUnion | null>(null);
  const [startSymbol, setStartSymbol] = useState<SymbolUnion | null>(null);

  // Ті самі символи, але як зображення — для легенди на аркуші PDF.
  const [facilityLegendImage, setFacilityLegendImage] = useState<HTMLImageElement | null>(null);
  const [startLegendImage, setStartLegendImage] = useState<HTMLImageElement | null>(null);

  useEffect(() => {
    let cancelled = false;

    if (!token) {
      setFacilitySymbol(null);
      setStartSymbol(null);
      setFacilityLegendImage(null);
      setStartLegendImage(null);
      return;
    }

    void resolveLayerPointSymbol('facility', {
      url: appConfig.services.facilities.url,
      token,
      attributes: facilityAttributes,
    }).then(async (symbol) => {
      const image = await symbolPreviewImage(symbol);
      if (cancelled) return;
      setFacilitySymbol(symbol);
      setFacilityLegendImage(image);
    });

    void resolveLayerPointSymbol('start', {
      url: appConfig.services.startPoints.url,
      token,
    }).then(async (symbol) => {
      const image = await symbolPreviewImage(symbol);
      if (cancelled) return;
      setStartSymbol(symbol);
      setStartLegendImage(image);
    });

    return () => {
      cancelled = true;
    };
  }, [token, facilityAttributes]);

  // Об'єднуємо всі опорні точки: геометрію маршруту, заклад і ділянку розмінування
  const allPoints = useMemo<LonLat[]>(() => {
    const pts: LonLat[] = [...route.geometry];
    if (facilityPoint) pts.push(facilityPoint);
    if (minefield?.location) pts.push(minefield.location);
    return pts;
  }, [route.geometry, facilityPoint, minefield?.location]);

  const bboxCenter = useMemo<LonLat>(() => geometryCenter(allPoints), [allPoints]);

  // Розрахунковий масштаб за замовчуванням (8 % запасу від країв, поправка WebMercator)
  const calculatedAutoScale = useMemo(
    () => autoScaleFor(allPoints, frame.wMm, frame.hMm),
    [allPoints, frame],
  );

  const [userScale, setUserScale] = useState<number | 'auto'>('auto');
  const [customScaleMode, setCustomScaleMode] = useState(false);
  const [customScaleText, setCustomScaleText] = useState('');

  // Масштаб врізки із закладом
  const [insetScale, setInsetScale] = useState<number>(DEFAULT_INSET_SCALE);
  const [insetCustomMode, setInsetCustomMode] = useState(false);
  const [insetCustomText, setInsetCustomText] = useState('');

  const currentScale = userScale === 'auto' ? calculatedAutoScale : userScale;

  // Оновлюємо розкладку за замовчуванням при зміні орієнтації.
  useEffect(() => {
    setLayout(defaultLayout(page, currentScale));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orientation]);

  // Рамка масштабної лінійки має розмір під довжину смуги для поточного
  // масштабу. Правий нижній кут зберігається, зокрема після перетягування.
  useEffect(() => {
    setLayout((prev) => {
      const next = fitScaleBarRect(prev.scaleBar, page, currentScale);
      const current = prev.scaleBar;
      const unchanged =
        current.xMm === next.xMm &&
        current.yMm === next.yMm &&
        current.wMm === next.wMm &&
        current.hMm === next.hMm;
      return unchanged ? prev : { ...prev, scaleBar: next };
    });
  }, [currentScale, page]);

  // Тексти для шапки, підписів та таблиці штампу
  const texts = useMemo<SheetTexts>(() => {
    const len = route.length ? ` ${route.length.toFixed(1)} км` : '';
    const tit = minefield?.name ? ` — ${minefield.name}` : '';
    return {
      heading: `CASEVAC${len}`,
      subheading:
        siteKind === 'cdsSite'
          ? `Централізований майданчик для знищення вибухонебезпечних предметів${tit}`
          : `Ділянка розмінування ${route.code}${tit}`,
      facilityCaption: facility?.address ? facility.address : (facility?.name ?? route.facilityName),
    };
  }, [route, minefield, facility, siteKind]);

  // === SVG логотипи та стрілка півночі ===
  const [logoImg, setLogoImg] = useState<HTMLImageElement | null>(null);
  const [northImg, setNorthImg] = useState<HTMLImageElement | null>(null);

  useEffect(() => {
    const base = import.meta.env.BASE_URL || '/';
    loadSvgImage(`${base}symbols/HALO%20Logo%20Dark.svg`)
      .then((img) => setLogoImg(img))
      .catch((e) => console.warn('Logo SVG error:', e));

    loadSvgImage(`${base}symbols/north-arrow.svg`)
      .then((img) => setNorthImg(img))
      .catch((e) => console.warn('North arrow SVG error:', e));
  }, []);

  // === Підпис медика, що обстежив маршрут, для блока «Складено» ===
  const [signatureImg, setSignatureImg] = useState<HTMLImageElement | null>(null);
  useEffect(() => {
    let cancelled = false;
    setSignatureImg(null);
    void loadSignatureImage(route.surveyedBy).then((img) => {
      if (!cancelled) setSignatureImg(img);
    });
    return () => {
      cancelled = true;
    };
  }, [route.surveyedBy]);

  // === Основна карта (Main Map) ===
  const mainMapRef = useRef<HTMLDivElement>(null);
  const mainViewRef = useRef<MapView | null>(null);
  const [mainReady, setMainReady] = useState(false);

  useEffect(() => {
    const el = mainMapRef.current;
    if (!el) return;

    setMainReady(false);

    const main = createSheetView(el, {
      routeGeometry: route.geometry,
      facilityPoint,
      startLabel: route.code,
      facilityLabel: facility?.name ?? route.facilityName,
      showLabels: true,
      center: bboxCenter,
      scale: currentScale,
      facilitySymbol,
      startSymbol,
    });

    mainViewRef.current = main;

    // Населені пункти з веб-карти Portal — тло під графікою маршруту.
    // У легенду PDF цей шар не додається.
    void addSettlementsLayer(main, {
      token,
      expiresAt: session?.expiresAt ?? 0,
    }).catch(() => undefined);

    main
      .when(async () => {
        // Масштаб розраховано детерміновано в autoScaleFor — центр охоплення
        // і знаменник задаються напряму, без goTo(extent).
        await applyViewScale(main, bboxCenter, currentScale);
        setMainReady(true);
      })
      .catch(() => undefined);

    return () => {
      mainViewRef.current = null;
      main.destroy();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [route.id, facilityPoint, orientation, facilitySymbol, startSymbol]);

  // === Врізка із закладом (Inset Map) ===
  const insetMapRef = useRef<HTMLDivElement>(null);
  const insetViewRef = useRef<MapView | null>(null);
  const [insetReady, setInsetReady] = useState(false);

  useEffect(() => {
    const el = insetMapRef.current;
    if (!el) return;

    setInsetReady(false);

    const inset = createSheetView(el, {
      routeGeometry: route.geometry,
      facilityPoint,
      startLabel: route.code,
      facilityLabel: facility?.name ?? route.facilityName,
      showLabels: false,
      center: facilityPoint,
      scale: insetScale,
      facilitySymbol,
      startSymbol,
    });

    insetViewRef.current = inset;

    inset
      .when(async () => {
        await applyViewScale(inset, facilityPoint, insetScale);
        setInsetReady(true);
      })
      .catch(() => undefined);

    return () => {
      insetViewRef.current = null;
      inset.destroy();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [route.id, facilityPoint, orientation, facilitySymbol, startSymbol]);

  // === Малювання елементів аркуша на попередньому перегляді ===
  const overlayCanvasRef = useRef<HTMLCanvasElement>(null);

  const HIT_ORDER: PrintElementId[] = ['north', 'logo', 'scaleBar', 'stamp', 'legend', 'header', 'inset'];

  const getSheetCoords = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = overlayCanvasRef.current;
    if (!canvas) return { xMm: 0, yMm: 0 };
    const rect = canvas.getBoundingClientRect();
    // Координати рахуємо часткою від фактичного розміру — так перетягування
    // працює за будь-якого масштабу попереднього перегляду.
    const xMm = rect.width > 0 ? ((e.clientX - rect.left) / rect.width) * page.widthMm : 0;
    const yMm = rect.height > 0 ? ((e.clientY - rect.top) / rect.height) * page.heightMm : 0;
    return { xMm, yMm };
  };

  const hitTest = (xMm: number, yMm: number, curLayout: PrintLayout): PrintElementId | null => {
    for (const id of HIT_ORDER) {
      const box = curLayout[id];
      if (box && xMm >= box.xMm && xMm <= box.xMm + box.wMm && yMm >= box.yMm && yMm <= box.yMm + box.hMm) {
        return id;
      }
    }
    return null;
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (mapPanEnabled) return;
    const { xMm, yMm } = getSheetCoords(e);
    const hit = hitTest(xMm, yMm, layout);
    if (hit) {
      e.currentTarget.setPointerCapture(e.pointerId);
      setDraggingId(hit);
      dragStartRef.current = {
        id: hit,
        startX: xMm,
        startY: yMm,
        initialRect: { ...layout[hit] },
      };
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (mapPanEnabled) return;
    const { xMm, yMm } = getSheetCoords(e);

    if (dragStartRef.current) {
      const { id, startX, startY, initialRect } = dragStartRef.current;
      const deltaX = xMm - startX;
      const deltaY = yMm - startY;

      const newRect = clampRect(
        {
          ...initialRect,
          xMm: initialRect.xMm + deltaX,
          yMm: initialRect.yMm + deltaY,
        },
        page,
      );

      setLayout((prev) => ({
        ...prev,
        [id]: newRect,
      }));
    } else {
      const hit = hitTest(xMm, yMm, layout);
      setHoveredId(hit);
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (dragStartRef.current) {
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // ignore
      }
      dragStartRef.current = null;
      setDraggingId(null);
    }
  };

  useEffect(() => {
    const canvas = overlayCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.clearRect(0, 0, canvas.width, canvas.height);
    drawSheet(ctx, {
      page,
      layout,
      visible: allElementsVisible(),
      texts,
      scale: currentScale,
      insetScale,
      dpi: 96,
      logo: logoImg,
      northArrow: northImg,
      signature: signatureImg,
      legendSymbols: {
        facility: facilityLegendImage,
        start: startLegendImage,
      },
    });

    // Якщо активний режим переміщення елементів — малюємо пунктирні контури
    if (!mapPanEnabled) {
      const k = PREVIEW_PX_PER_MM;
      ctx.save();
      const elementIds: PrintElementId[] = [
        'header',
        'logo',
        'north',
        'legend',
        'scaleBar',
        'stamp',
        'inset',
      ];
      for (const id of elementIds) {
        const box = layout[id];
        if (!box) continue;
        const isSelected = draggingId === id || hoveredId === id;
        ctx.strokeStyle = isSelected ? '#1f7a5c' : 'rgba(31, 122, 92, 0.45)';
        ctx.lineWidth = isSelected ? 2 : 1;
        ctx.setLineDash([4, 3]);
        ctx.strokeRect(box.xMm * k, box.yMm * k, box.wMm * k, box.hMm * k);

        if (isSelected) {
          ctx.fillStyle = 'rgba(31, 122, 92, 0.08)';
          ctx.fillRect(box.xMm * k, box.yMm * k, box.wMm * k, box.hMm * k);
        }
      }
      ctx.restore();
    }
  }, [
    page,
    layout,
    texts,
    currentScale,
    insetScale,
    logoImg,
    northImg,
    signatureImg,
    facilityLegendImage,
    startLegendImage,
    mapPanEnabled,
    draggingId,
    hoveredId,
  ]);

  // Зміна масштабу основної карти з випадаючого списку / поля «Інший масштаб»
  const handleScaleChange = (val: string) => {
    if (val === 'custom') {
      setCustomScaleMode(true);
      return;
    }
    setCustomScaleMode(false);
    if (val === 'auto') {
      setUserScale('auto');
      if (mainViewRef.current) {
        void applyViewScale(mainViewRef.current, bboxCenter, calculatedAutoScale);
      }
      return;
    }
    const num = Number(val);
    setUserScale(num);
    if (mainViewRef.current) {
      mainViewRef.current.goTo({ scale: num }, { animate: false });
    }
  };

  // Ручне введення масштабу основної карти
  const handleCustomScaleInput = (raw: string) => {
    setCustomScaleText(raw);
    const num = Number(raw);
    if (raw.trim() !== '' && Number.isFinite(num) && num >= 100) {
      const rounded = Math.round(num);
      setUserScale(rounded);
      mainViewRef.current?.goTo({ scale: rounded }, { animate: false });
    }
  };

  // Зміна масштабу врізки із закладом
  const handleInsetScaleChange = (val: string) => {
    if (val === 'custom') {
      setInsetCustomMode(true);
      return;
    }
    setInsetCustomMode(false);
    const num = Number(val);
    setInsetScale(num);
    if (insetViewRef.current) {
      void applyViewScale(insetViewRef.current, facilityPoint, num);
    }
  };

  // Ручне введення масштабу врізки
  const handleInsetCustomInput = (raw: string) => {
    setInsetCustomText(raw);
    const num = Number(raw);
    if (raw.trim() !== '' && Number.isFinite(num) && num >= 100) {
      const rounded = Math.round(num);
      setInsetScale(rounded);
      if (insetViewRef.current) {
        void applyViewScale(insetViewRef.current, facilityPoint, rounded);
      }
    }
  };

  // === Масштабування попереднього перегляду під доступну площу екрана ===
  const stageRef = useRef<HTMLDivElement>(null);
  const [previewFit, setPreviewFit] = useState(1);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const update = () => {
      const availW = Math.max(160, el.clientWidth - 40);
      const availH = Math.max(160, el.clientHeight - 40);
      const fit = Math.min(availW / designW, availH / designH, 1);
      setPreviewFit(Math.max(fit, 0.15));
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, [designW, designH]);

  // === Експорт PDF ===
  const [exporting, setExporting] = useState(false);

  const handleExport = async () => {
    const main = mainViewRef.current;
    if (!main || !mainReady) {
      notify('Карти ще завантажуються, зачекайте кілька секунд.', 'error');
      return;
    }

    setExporting(true);
    try {
      const pxPerMm = EXPORT_DPI / 25.4;
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(page.widthMm * pxPerMm);
      canvas.height = Math.round(page.heightMm * pxPerMm);
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Помилка ініціалізації Canvas');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      await waitForViewIdle(main);

      // Знімок основної карти
      const mainShot = await main.takeScreenshot({
        width: Math.round(frame.wMm * pxPerMm),
        height: Math.round(frame.hMm * pxPerMm),
      });
      const mainImg = new Image();
      mainImg.src = mainShot.dataUrl;
      await new Promise((r) => (mainImg.onload = r));
      ctx.drawImage(
        mainImg,
        frame.xMm * pxPerMm,
        frame.yMm * pxPerMm,
        frame.wMm * pxPerMm,
        frame.hMm * pxPerMm,
      );

      // Знімок врізки із закладом
      const inset = insetViewRef.current;
      if (inset) {
        await waitForViewIdle(inset);
        const insetShot = await inset.takeScreenshot({
          width: Math.round(layout.inset.wMm * pxPerMm),
          height: Math.round(layout.inset.hMm * pxPerMm),
        });
        const insetImg = new Image();
        insetImg.src = insetShot.dataUrl;
        await new Promise((r) => (insetImg.onload = r));
        ctx.drawImage(
          insetImg,
          layout.inset.xMm * pxPerMm,
          layout.inset.yMm * pxPerMm,
          layout.inset.wMm * pxPerMm,
          layout.inset.hMm * pxPerMm,
        );
      }

      // Малюємо всі елементи аркуша (шапка, логотип, стрілка півночі, легенда, лінійка, таблиця)
      drawSheet(ctx, {
        page,
        layout,
        visible: allElementsVisible(),
        texts,
        scale: currentScale,
        insetScale,
        dpi: EXPORT_DPI,
        logo: logoImg,
        northArrow: northImg,
        signature: signatureImg,
        legendSymbols: {
          facility: facilityLegendImage,
          start: startLegendImage,
        },
      });

      // Формуємо JPEG та загортаємо в PDF
      const jpeg = await new Promise<Blob>((res, rej) =>
        canvas.toBlob(
          (b) => (b ? res(b) : rej(new Error('Помилка створення зображення'))),
          'image/jpeg',
          0.94,
        ),
      );
      const pdf = await jpegToPdf({ blob: jpeg, widthPx: canvas.width, heightPx: canvas.height }, page);
      saveAs(pdf, `${route.code || 'casevac'}-casevac-map.pdf`);
      notify('PDF карту успішно збережено', 'success');
    } catch (err: any) {
      console.error(err);
      notify(err?.message || 'Помилка генерації PDF', 'error');
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="print-export-overlay">
      <section
        className="print-export-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Експорт карти маршруту"
      >
        <header className="print-export-header">
          <div>
            <h2>Карта маршруту {route.code}</h2>
            <p>
              {facility?.name ?? route.facilityName} · A4 {page.widthMm}×{page.heightMm} мм · масштаб{' '}
              {scaleLabel(currentScale)}
            </p>
          </div>
          <div className="print-export-header-actions">
            <button className="icon-button" onClick={onClose} aria-label="Закрити" type="button">
              <X size={19} />
            </button>
          </div>
        </header>

        <div className="print-export-body">
          <aside className="print-export-controls">
            <div className="print-control">
              <span className="print-control-label">Орієнтація</span>
              <div className="print-segmented">
                <button
                  type="button"
                  className={orientation === 'landscape' ? 'selected' : ''}
                  onClick={() => setOrientation('landscape')}
                >
                  Альбомна
                </button>
                <button
                  type="button"
                  className={orientation === 'portrait' ? 'selected' : ''}
                  onClick={() => setOrientation('portrait')}
                >
                  Портретна
                </button>
              </div>
            </div>

            <div className="print-control">
              <span className="print-control-label">Масштаб карти</span>
              <select
                value={customScaleMode ? 'custom' : userScale === 'auto' ? 'auto' : String(userScale)}
                onChange={(e) => handleScaleChange(e.target.value)}
              >
                <option value="auto">Авто — {scaleLabel(calculatedAutoScale)}</option>
                {MAIN_SCALE_OPTIONS.map((v) => (
                  <option key={v} value={v}>
                    {scaleLabel(v)}
                  </option>
                ))}
                <option value="custom">Інший масштаб…</option>
              </select>
              {customScaleMode && (
                <input
                  type="number"
                  min={100}
                  step={500}
                  value={customScaleText}
                  placeholder="Наприклад 75000"
                  onChange={(e) => handleCustomScaleInput(e.target.value)}
                />
              )}
            </div>

            <div className="print-control">
              <span className="print-control-label">Масштаб врізки</span>
              <select
                value={insetCustomMode ? 'custom' : String(insetScale)}
                onChange={(e) => handleInsetScaleChange(e.target.value)}
              >
                {INSET_SCALE_OPTIONS.map((v) => (
                  <option key={v} value={v}>
                    {scaleLabel(v)}
                  </option>
                ))}
                <option value="custom">Інший масштаб…</option>
              </select>
              {insetCustomMode && (
                <input
                  type="number"
                  min={100}
                  step={500}
                  value={insetCustomText}
                  placeholder="Наприклад 3500"
                  onChange={(e) => handleInsetCustomInput(e.target.value)}
                />
              )}
            </div>

            <div className="print-control">
              <span className="print-control-label">Переміщення</span>
              <div className="print-segmented">
                <button
                  type="button"
                  className={mapPanEnabled ? 'selected' : ''}
                  onClick={() => setMapPanEnabled(true)}
                  title="Переміщення вмісту основної карти та врізки"
                >
                  Карти
                </button>
                <button
                  type="button"
                  className={!mapPanEnabled ? 'selected' : ''}
                  onClick={() => setMapPanEnabled(false)}
                  title="Переміщення елементів аркуша та екстенту врізки"
                >
                  Елементи
                </button>
              </div>
            </div>

            <p className="print-control-hint">
              {mapPanEnabled
                ? 'Перетягуйте карту всередині аркуша для точного налаштування положення маршруту.'
                : 'Перетягуйте мишкою будь-який елемент на аркуші (логотип, стрілку, легенду, штамп, врізку).'}
            </p>

            {!mapPanEnabled && (
              <button
                type="button"
                className="button button-secondary"
                style={{ fontSize: 11, padding: '4px 8px', alignSelf: 'flex-start', marginTop: -4 }}
                onClick={() => setLayout(defaultLayout(page, currentScale))}
                title="Повернути початкове розташування елементів"
              >
                Скинути позиції
              </button>
            )}

            <button
              className="button button-primary print-export-submit"
              onClick={() => void handleExport()}
              disabled={exporting}
              type="button"
            >
              {exporting ? <Loader2 size={16} className="spin" /> : <Download size={16} />}
              {exporting ? 'Формуємо PDF…' : 'Завантажити PDF'}
            </button>
          </aside>

          <div className="print-export-stage" ref={stageRef}>
            {/* Тримач підігнаний під масштабовані розміри аркуша, щоб сцена
                не прокручувалася й аркуш завжди вміщався в екран */}
            <div
              className="print-sheet-holder"
              style={{ width: designW * previewFit, height: designH * previewFit }}
            >
              <div
                className="print-sheet"
                style={{
                  width: designW,
                  height: designH,
                  transform: `scale(${previewFit})`,
                }}
              >
                {/* Основна карта */}
                <div
                  ref={mainMapRef}
                  className="print-sheet-map"
                  style={{
                    left: frame.xMm * PREVIEW_PX_PER_MM,
                    top: frame.yMm * PREVIEW_PX_PER_MM,
                    width: frame.wMm * PREVIEW_PX_PER_MM,
                    height: frame.hMm * PREVIEW_PX_PER_MM,
                    pointerEvents: mapPanEnabled ? 'auto' : 'none',
                  }}
                />

                {/* Врізка із закладом */}
                <div
                  ref={insetMapRef}
                  className="print-sheet-map print-sheet-inset"
                  style={{
                    left: layout.inset.xMm * PREVIEW_PX_PER_MM,
                    top: layout.inset.yMm * PREVIEW_PX_PER_MM,
                    width: layout.inset.wMm * PREVIEW_PX_PER_MM,
                    height: layout.inset.hMm * PREVIEW_PX_PER_MM,
                    pointerEvents: mapPanEnabled ? 'auto' : 'none',
                  }}
                />

                {/* Оверлей-полотно з елементами оформлення */}
                <canvas
                  ref={overlayCanvasRef}
                  className="print-sheet-overlay"
                  width={designW}
                  height={designH}
                  onPointerDown={handlePointerDown}
                  onPointerMove={handlePointerMove}
                  onPointerUp={handlePointerUp}
                  onPointerCancel={handlePointerUp}
                  style={{
                    position: 'absolute',
                    inset: 0,
                    pointerEvents: mapPanEnabled ? 'none' : 'auto',
                    cursor: mapPanEnabled
                      ? 'default'
                      : draggingId
                        ? 'grabbing'
                        : hoveredId
                          ? 'grab'
                          : 'default',
                  }}
                />

                {(!mainReady || !insetReady) && (
                  <div className="print-sheet-loading">
                    <Loader2 size={18} className="spin" /> Завантаження карт…
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
