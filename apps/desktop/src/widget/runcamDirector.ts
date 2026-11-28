import * as THREE from "three";

const RUNCAM_RETURN_DURATION_S = 0.25;

export interface RuncamPose {
  position: THREE.Vector3;
  quaternion: THREE.Quaternion;
  fov: number;
  near: number;
  far: number;
}

type DirectorState = "idle" | "takeover" | "returning";

export class RuncamDirector {
  private state: DirectorState = "idle";
  private returnElapsed = 0;
  private returnFrom: RuncamPose | null = null;
  private lastValidPose: RuncamPose | null = null;

  constructor(
    private runcam: THREE.PerspectiveCamera,
    private defaultPose: RuncamPose,
  ) {}

  /** Check whether a clip contains animation tracks targeting RUNCAM. */
  static wantsTakeover(clip: THREE.AnimationClip | null): boolean {
    if (!clip) return false;
    return clip.tracks.some(
      (t) =>
        t.name.startsWith("RUNCAM.position") ||
        t.name.startsWith("RUNCAM.quaternion") ||
        t.name.startsWith("RUNCAM.translation") ||
        t.name.startsWith("RUNCAM.rotation"),
    );
  }

  /**
   * Per-frame update. Returns a camera pose to apply, or null if the stage
   * camera should remain at its default.
   */
  tick(dt: number, wantsTakeover: boolean): RuncamPose | null {
    if (wantsTakeover) {
      if (this.state !== "takeover") {
        this.state = "takeover";
        this.returnElapsed = 0;
        this.returnFrom = null;
      }
      const pose = this.readWorldPose();
      if (pose && this.isPoseValid(pose)) {
        this.lastValidPose = pose;
        return pose;
      }
      // NaN / non-finite: keep last valid frame
      return this.lastValidPose;
    }

    // !wantsTakeover
    if (this.state === "idle") return null;

    if (this.state === "takeover") {
      this.state = "returning";
      this.returnElapsed = 0;
      this.returnFrom = this.lastValidPose ?? this.defaultPose;
    }

    // returning
    this.returnElapsed += dt;
    if (this.returnElapsed >= RUNCAM_RETURN_DURATION_S) {
      this.state = "idle";
      this.returnElapsed = 0;
      this.returnFrom = null;
      this.lastValidPose = null;
      return this.snapToDefault();
    }

    const t = this.returnElapsed / RUNCAM_RETURN_DURATION_S;
    return this.interpolatePose(this.returnFrom!, this.defaultPose, t);
  }

  /** Current state, exposed for tests. */
  getState(): DirectorState {
    return this.state;
  }

  private readWorldPose(): RuncamPose {
    this.runcam.updateMatrixWorld(true);
    return {
      position: this.runcam.getWorldPosition(new THREE.Vector3()),
      quaternion: this.runcam.getWorldQuaternion(new THREE.Quaternion()),
      fov: this.runcam.fov,
      near: this.runcam.near,
      far: this.runcam.far,
    };
  }

  private isPoseValid(pose: RuncamPose): boolean {
    return (
      Number.isFinite(pose.position.x) &&
      Number.isFinite(pose.position.y) &&
      Number.isFinite(pose.position.z) &&
      Number.isFinite(pose.quaternion.x) &&
      Number.isFinite(pose.quaternion.y) &&
      Number.isFinite(pose.quaternion.z) &&
      Number.isFinite(pose.quaternion.w) &&
      Number.isFinite(pose.fov) &&
      Number.isFinite(pose.near) &&
      Number.isFinite(pose.far)
    );
  }

  private snapToDefault(): RuncamPose {
    return {
      position: this.defaultPose.position.clone(),
      quaternion: this.defaultPose.quaternion.clone(),
      fov: this.defaultPose.fov,
      near: this.defaultPose.near,
      far: this.defaultPose.far,
    };
  }

  private interpolatePose(from: RuncamPose, to: RuncamPose, t: number): RuncamPose {
    const st = t * t * (3 - 2 * t); // smoothstep for position
    return {
      position: new THREE.Vector3().lerpVectors(from.position, to.position, st),
      quaternion: new THREE.Quaternion().slerpQuaternions(from.quaternion, to.quaternion, st),
      fov: from.fov + (to.fov - from.fov) * t,
      near: from.near + (to.near - from.near) * t,
      far: from.far + (to.far - from.far) * t,
    };
  }
}
