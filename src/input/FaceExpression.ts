import type { FaceLandmarker } from '@mediapipe/tasks-vision';

// 复用手势追踪的本地 WASM；面部模型随应用发布，不向外发送视频帧。
const WASM = `${import.meta.env.BASE_URL}mediapipe/wasm`;
const MODEL = `${import.meta.env.BASE_URL}mediapipe/face_landmarker.task`;

/** 下列标签是面部动作的演示性联想，不是情绪识别模型的预测，更不能代表真实心理状态。 */
function describeExpression(categories: Array<{ categoryName: string; score: number }>): string {
  const values = new Map(categories.map((c) => [c.categoryName, c.score]));
  const get = (key: string) => values.get(key) ?? 0;
  const avg = (a: string, b: string) => (get(a) + get(b)) / 2;
  const smile = avg('mouthSmileLeft', 'mouthSmileRight');
  const frown = avg('mouthFrownLeft', 'mouthFrownRight');
  const browDown = avg('browDownLeft', 'browDownRight');
  const browUp = (get('browInnerUp') + avg('browOuterUpLeft', 'browOuterUpRight')) / 2;
  const jaw = get('jawOpen');
  const eyeWide = avg('eyeWideLeft', 'eyeWideRight');

  const cues: string[] = [];
  if (smile > 0.4) cues.push('嘴角上扬（类似开心）');
  if (frown > 0.42 && smile < 0.35) cues.push('嘴角下压（类似难过）');
  if (browDown > 0.45 && smile < 0.35) cues.push('眉头紧锁（类似愤怒）');
  if (browUp > 0.45) cues.push('眉毛上扬');
  if (eyeWide > 0.48) cues.push('睁大眼睛');
  if (jaw > 0.45) cues.push('张嘴');
  return cues.length ? cues.join(' · ') : '未见明显表情动作';
}

export class FaceExpression {
  private landmarker: FaceLandmarker | null = null;
  private timer: number | null = null;
  private lastVideoTime = -1;
  private stopped = false;
  onUpdate: ((text: string) => void) | null = null;

  constructor(private video: HTMLVideoElement) {}

  async start(): Promise<void> {
    try {
      const { FilesetResolver, FaceLandmarker } = await import('@mediapipe/tasks-vision');
      if (this.stopped) return;
      const fileset = await FilesetResolver.forVisionTasks(WASM);
      if (this.stopped) return;
      const landmarker = await FaceLandmarker.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: MODEL, delegate: 'CPU' },
        runningMode: 'VIDEO', numFaces: 1, outputFaceBlendshapes: true,
      });
      if (this.stopped) { landmarker.close(); return; }
      this.landmarker = landmarker;
      this.onUpdate?.('正在观察表情线索…');
      this.tick();
    } catch (error) {
      this.stop();
      throw error;
    }
  }

  private tick(): void {
    if (this.stopped) return;
    if (!document.hidden && this.video.readyState >= 2 && this.video.currentTime !== this.lastVideoTime) {
      this.lastVideoTime = this.video.currentTime;
      try {
        const result = this.landmarker!.detectForVideo(this.video, performance.now());
        const categories = result.faceBlendshapes[0]?.categories;
        this.onUpdate?.(categories ? describeExpression(categories) : '未检测到面部');
      } catch {
        this.onUpdate?.('表情分析暂不可用，请关闭后重试');
        this.stop();
        return;
      }
    }
    this.timer = window.setTimeout(() => this.tick(), 250);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.landmarker?.close();
    this.landmarker = null;
    this.onUpdate = null;
  }
}
