import { PartialProfile, Profile } from '../api/profileProvider'

/**
 * What a profile dragged out of the profile sidebar carries through CDK drag & drop. Split-tab
 * drop zones and the tab bar accept it like a tab and open the profile where it lands.
 */
export class ProfileDragItem {
    constructor (public readonly profile: PartialProfile<Profile>) { }
}
