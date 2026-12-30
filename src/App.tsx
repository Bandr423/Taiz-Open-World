import { useState, useEffect, useRef, useCallback } from 'react';
import { CitySandbox } from './components/CitySandbox';

export default function App() {
  const [appState, setAppState] = useState<'menu' | 'loading' | 'game'>('loading');
  const [loadingProgress, setLoadingProgress] = useState(0);
  const [loadingLabel, setLoadingLabel] = useState('تهيئة محاكي تعز ثلاثي الأبعاد...');
  const [assetErrors, setAssetErrors] = useState<string[]>([]);
  const [initialTimeOfDay] = useState<number>(8.5);
  const [isMuted, setIsMuted] = useState<boolean>(true);
  const [activeDistrict, setActiveDistrict] = useState<string>('SouqAlQahira');
  const transitionTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (transitionTimerRef.current !== null) {
        window.clearTimeout(transitionTimerRef.current);
      }
    };
  }, []);

  const handleLoadingProgress = useCallback((progress: number, label: string) => {
    setLoadingProgress(progress);
    setLoadingLabel(label);

    if (label.includes('(')) {
      const error = label.split('(')[1].replace(')', '');
      const fileName = label.split(' (')[0];
      setAssetErrors((prev) => (prev.includes(`${fileName}: ${error}`) ? prev : [...prev, `${fileName}: ${error}`]));
    }

    if (progress >= 100) {
      if (transitionTimerRef.current !== null) {
        window.clearTimeout(transitionTimerRef.current);
      }
      transitionTimerRef.current = window.setTimeout(() => {
        setAppState((prev) => (prev === 'loading' ? 'game' : prev));
        transitionTimerRef.current = null;
      }, 150);
    }
  }, []);

  return (
    <div className="w-screen h-screen h-dvh bg-[#060608] text-gray-100 overflow-hidden font-sans antialiased selection:bg-amber-500 selection:text-black relative">
      {/* Lightweight Simulator Loading Overlay (direct entry into Taiz GIS fullscreen) */}
      {appState === 'loading' && (
        <div className="absolute inset-0 z-[110] bg-[#08090c] flex flex-col items-center justify-center p-8">
          <div className="max-w-md w-full space-y-6">
            <div className="flex items-center gap-3">
              <div className="w-11 h-11 rounded-xl bg-amber-500 flex items-center justify-center text-black font-black text-xl">
                T
              </div>
              <div>
                <h1 className="text-lg font-extrabold tracking-tight text-white">
                  TAIZ GTA — محاكي تعز الجغرافي
                </h1>
                <p className="text-[11px] text-gray-400 font-mono">
                  WebGL Browser Simulator · Medium Balanced Profile
                </p>
              </div>
            </div>

            <div className="space-y-2">
              <div className="flex justify-between items-end">
                <span className="text-amber-400 font-mono text-xs font-bold tracking-wide uppercase">
                  Loading Taiz World
                </span>
                <span className="text-white font-mono tabular-nums text-lg font-black">
                  {loadingProgress}%
                </span>
              </div>
              <div className="w-full h-1.5 bg-white/10 rounded-full overflow-hidden">
                <div
                  className="h-full bg-amber-500 transition-all duration-200 ease-out"
                  style={{ width: `${loadingProgress}%` }}
                />
              </div>
              <p className="text-[11px] font-mono text-gray-400 truncate">{loadingLabel}</p>
            </div>

            {assetErrors.length > 0 && (
              <div className="p-3 bg-rose-500/10 border border-rose-500/20 rounded-xl space-y-1">
                <p className="text-[10px] text-rose-400 font-bold uppercase tracking-wider">
                  Asset Warnings
                </p>
                <div className="max-h-20 overflow-y-auto space-y-0.5 pr-1">
                  {assetErrors.map((err, i) => (
                    <p key={i} className="text-[10px] text-rose-300/80 font-mono">
                      {err}
                    </p>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Fullscreen 3D Simulator Stage */}
      <main className="w-full h-full overflow-hidden">
        <CitySandbox
          timeOfDay={initialTimeOfDay}
          isMuted={isMuted}
          setIsMuted={setIsMuted}
          activeDistrict={activeDistrict}
          setActiveDistrict={setActiveDistrict}
          shouldLoadSave={false}
          onLoadingProgress={handleLoadingProgress}
          appState={appState}
        />
      </main>
    </div>
  );
}
