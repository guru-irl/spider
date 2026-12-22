import {verifyPolicyNativeClosure,type NativeClosureFile} from './deploy-v14-native-closure';

export type NativePolicy={tree:string;files:NativeClosureFile[]};

/** The authenticated local section must describe the independently observed installation. */
export function checkNativePolicy(native:NativePolicy,tree:string,platform:string,arch:string,machine:string):void {
  try {
    if(native.tree!==tree)throw Error('tree-mismatch');
    verifyPolicyNativeClosure({v:2,machines:{[machine]:{native}}},machine,platform,arch);
  }catch{throw Error('snapshot-native');}
}
