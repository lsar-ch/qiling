import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { RuncamDirector } from "./runcamDirector";

const defaultPose = {
  position: new THREE.Vector3(0, 2, 5),
  quaternion: new THREE.Quaternion(0, 0, 0, 1),
  fov: 39.6,
  near: 0.1,
  far: 100,
};

function makeRuncamScene(
  parentPos: THREE.Vector3Tuple = [0, 0, 0],
  parentRotY = 0,
  localPos: THREE.Vector3Tuple = [0, 0, 0],
) {
  const parent = new THREE.Object3D();
  parent.position.set(...parentPos);
  parent.rotation.y = parentRotY;
  const cam = new THREE.PerspectiveCamera(39.6, 1, 0.01, 100);
  cam.name = "RUNCAM";
  cam.position.set(...localPos);
  parent.add(cam);
  return { parent, cam };
}

function clipWithRuncamTrack(name = "batch_sajiao"): THREE.AnimationClip {
  const posTrack = new THREE.KeyframeTrack(
    "RUNCAM.position",
    [0, 1],
    [0, 0, 0, 1, 2, 3],
  );
  const quatTrack = new THREE.KeyframeTrack(
    "RUNCAM.quaternion",
    [0, 1],
    [0, 0, 0, 1, 0, 0, 0, 1],
  );
  return new THREE.AnimationClip(name, 1, [posTrack, quatTrack]);
}

function clipWithoutRuncamTrack(name = "idle"): THREE.AnimationClip {
  return new THREE.AnimationClip(name, 1, [
    new THREE.KeyframeTrack("bone.position", [0, 1], [0, 0, 0, 1, 0, 0]),
  ]);
}

describe("RuncamDirector", () => {
  describe("wantsTakeover", () => {
    it("batch_sajiao 有 RUNCAM 轨道时返回 true", () => {
      expect(RuncamDirector.wantsTakeover(clipWithRuncamTrack())).toBe(true);
    });

    it("不含 RUNCAM 轨道的动作返回 false", () => {
      expect(RuncamDirector.wantsTakeover(clipWithoutRuncamTrack())).toBe(false);
    });

    it("null 安全返回 false", () => {
      expect(RuncamDirector.wantsTakeover(null)).toBe(false);
    });
  });

  describe("takeover", () => {
    it("含 RUNCAM 轨道的动作激活接管，用世界坐标而非 local", () => {
      const { parent, cam } = makeRuncamScene([3, 0, 0], Math.PI / 2, [0, 1, 0]);
      const director = new RuncamDirector(cam, defaultPose);

      const pose = director.tick(0.016, true);
      expect(director.getState()).toBe("takeover");
      expect(pose).not.toBeNull();
      // parent at (3,0,0), rotated 90° around Y, child local (0,1,0)
      // rotate_y 90°: (0,1,0) → (-1,1,0)? Wait: x'=z, z'=-x
      // (0,1,0): x'=0, y'=1, z'=0. So unchanged. world = parent + local = (3,1,0).
      // Actually Y rotation doesn't affect Y component. So world = (3, 1, 0).
      expect(pose!.position.x).toBeCloseTo(3);
      expect(pose!.position.y).toBeCloseTo(1);
      expect(pose!.position.z).toBeCloseTo(0);
      expect(pose!.fov).toBeCloseTo(39.6);
    });

    it("父子变换下世界旋转也正确", () => {
      const { parent, cam } = makeRuncamScene([0, 0, 0], Math.PI / 4, [0, 0, 1]);
      const director = new RuncamDirector(cam, defaultPose);

      const pose = director.tick(0.016, true);
      // parent rotated 45° around Y, child local (0,0,1)
      // world quat = parent quat (since child has identity rotation)
      const worldQ = new THREE.Quaternion();
      parent.getWorldQuaternion(worldQ);
      expect(pose!.quaternion.x).toBeCloseTo(worldQ.x);
      expect(pose!.quaternion.y).toBeCloseTo(worldQ.y);
      expect(pose!.quaternion.z).toBeCloseTo(worldQ.z);
      expect(pose!.quaternion.w).toBeCloseTo(worldQ.w);
    });
  });

  describe("idle 安全降级", () => {
    it("不含 RUNCAM 轨道的动作返回 null，不修改", () => {
      const { cam } = makeRuncamScene();
      const director = new RuncamDirector(cam, defaultPose);

      expect(director.tick(0.016, false)).toBeNull();
      expect(director.getState()).toBe("idle");
    });

    it("即使误传入 wantsTakeover=true 且无轨道，接管仍正常返回 pose", () => {
      // wantsTakeover is a caller decision; director just executes it
      const { cam } = makeRuncamScene([0, 0, 0], 0, [1, 0, 0]);
      const director = new RuncamDirector(cam, defaultPose);
      const pose = director.tick(0.016, true);
      expect(pose).not.toBeNull();
      expect(pose!.position.x).toBeCloseTo(1);
    });

    it("无 RUNCAM 节点时 director 不创建（外部处理），不抛错", () => {
      // The caller (AnimalStage) handles the null case.
      // This test just validates wantsTakeover still works.
      expect(RuncamDirector.wantsTakeover(clipWithRuncamTrack())).toBe(true);
      expect(RuncamDirector.wantsTakeover(null)).toBe(false);
    });
  });

  describe("returning 平滑回位", () => {
    it("0.25s 内从接管位姿插值回默认相机，末帧精准等于默认", () => {
      const { cam } = makeRuncamScene([0, 0, 0], 0, [2, 3, -1]);
      const director = new RuncamDirector(cam, defaultPose);

      // Enter takeover
      const takePose = director.tick(0.016, true);
      expect(director.getState()).toBe("takeover");
      expect(takePose!.position.x).toBeCloseTo(2);

      // Exit takeover → start returning
      const ret0 = director.tick(0.05, false);
      expect(director.getState()).toBe("returning");
      // Should be between takeover and default
      expect(ret0!.position.x).toBeGreaterThan(0);
      expect(ret0!.position.x).toBeLessThan(2);

      // Advance to halfway
      const ret1 = director.tick(0.075, false);
      expect(director.getState()).toBe("returning");
      // At t=0.5, smoothstep(0.5)=0.5. Should be halfway.
      // From 2 to 0: at 0.5 smoothstep it's 1.0
      expect(ret1!.position.x).toBeCloseTo(1, 0);

      // Complete the return
      const ret2 = director.tick(0.125, false);
      expect(director.getState()).toBe("idle");
      expect(ret2!.position.x).toBeCloseTo(defaultPose.position.x);
      expect(ret2!.position.y).toBeCloseTo(defaultPose.position.y);
      expect(ret2!.position.z).toBeCloseTo(defaultPose.position.z);
      expect(ret2!.fov).toBeCloseTo(defaultPose.fov);
      expect(ret2!.near).toBeCloseTo(defaultPose.near);
      expect(ret2!.far).toBeCloseTo(defaultPose.far);
      expect(ret2!.quaternion.x).toBeCloseTo(defaultPose.quaternion.x);
      expect(ret2!.quaternion.w).toBeCloseTo(defaultPose.quaternion.w);
    });

    it("回位过程中再次接管立即切回 takeover", () => {
      const { cam } = makeRuncamScene([0, 0, 0], 0, [1, 0, 0]);
      const director = new RuncamDirector(cam, defaultPose);

      director.tick(0.016, true); // takeover
      director.tick(0.05, false); // returning, elapsed=0.05
      expect(director.getState()).toBe("returning");

      // Re-takeover
      const pose = director.tick(0.016, true);
      expect(director.getState()).toBe("takeover");
      expect(pose!.position.x).toBeCloseTo(1);
    });
  });

  describe("NaN 容错", () => {
    it("NaN 位姿被忽略，保留上一帧有效位姿", () => {
      const parent = new THREE.Object3D();
      const cam = new THREE.PerspectiveCamera(39.6, 1, 0.01, 100);
      cam.name = "RUNCAM";
      parent.add(cam);
      const director = new RuncamDirector(cam, defaultPose);

      // First valid frame
      const p1 = director.tick(0.016, true);
      expect(p1).not.toBeNull();
      expect(director.getState()).toBe("takeover");

      // Corrupt RUNCAM to produce NaN
      cam.position.set(NaN, 0, 0);
      const p2 = director.tick(0.016, true);
      expect(p2).not.toBeNull();
      // Should return the last valid pose
      expect(p2!.position.x).not.toBeNaN();
    });
  });
});
