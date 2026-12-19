import EmoteMenuButtonComponent from '@core/Chat/Components/EmoteMenuButtonComponent'
import EmoteMenuComponent from '@core/Chat/Components/EmoteMenuComponent'
import QuickEmotesHolderComponent from '@core/Chat/Components/QuickEmotesHolderComponent'
import { PROVIDER_ENUM, U_TAG_NTV_AFFIX } from '@core/Common/constants'
import DOMEventManager from '@core/Common/DOMEventManager'
import { EMOTE_CLASSES } from '@core/Common/EmoteClasses'
import { Logger } from '@core/Common/Logger'
import type { RateLimiterState } from '@core/Common/RateLimiter'
import {
	assertArgDefined,
	cleanupHTML,
	escapeHTML,
	findNodeWithTextContent,
	hex2rgb,
	isElementInDOM,
	parseHTML,
	waitForElements,
	waitForTargetedElements
} from '@core/Common/utils'
import type { Badge } from '@core/Emotes/BadgeProvider'
import InputController from '@core/Input/InputController'
import AbstractUserInterface from '@core/UI/AbstractUserInterface'
import { Caret } from '@core/UI/Caret'
import RateLimitProgressBarComponent from '@core/UI/Components/RateLimitProgressBarComponent'
import { VerticalMenuComponent } from '@core/UI/Components/VerticalMenuComponent'
import type UserInfoModal from '@core/Users/UserInfoModal'
import type { User } from '@core/Users/UsersDatastore'
import { KICK_EVENT_SEND_MESSAGE_RATE_LIMIT_UPDATE } from './KickEvents'

const logger = new Logger()
const { log, info, error } = logger.destruct()

export class KickUserInterface extends AbstractUserInterface {
	private abortController = new AbortController()
	private domEventManager = new DOMEventManager()
	private rootEventBusSubscriptions: Array<{ event: string; callback: Function }> = []

	private chatObserver: MutationObserver | null = null
	private footerObserver: MutationObserver | null = null
	private deletedChatEntryObserver: MutationObserver | null = null
	private inputComponentObserver: MutationObserver | null = null
	private submitButtonObserver: MutationObserver | null = null
	private replyObserver: MutationObserver | null = null
	private pinnedMessageObserver: MutationObserver | null = null
	private vodChatroomObserver: MutationObserver | null = null
	private emoteMenu: EmoteMenuComponent | null = null
	private emoteMenuButton: EmoteMenuButtonComponent | null = null
	private emoteMenuButtonObserver: MutationObserver | null = null
	private quickEmotesHolder: QuickEmotesHolderComponent | null = null
	private sendMessageRateLimitProgressBar: RateLimitProgressBarComponent | null = null
	private quickEmotesHolderObserver: MutationObserver | null = null
	private celebrationsContainerEl: HTMLElement | null = null
	private clearQueuedChatMessagesInterval: NodeJS.Timeout | null = null
	private reloadUIhackInterval: NodeJS.Timeout | null = null

	// Timeout handles for resetting panic counters in various MutationObservers
	private emoteMenuButtonPanicResetTimeout: number | null = null
	private quickEmotesHolderPanicResetTimeout: number | null = null
	private inputComponentPanicResetTimeout: number | null = null
	private submitButtonPanicResetTimeout: number | null = null

	private currentEmoteTooltip: HTMLElement | null = null
	private currentEmoteTooltipTarget: HTMLElement | null = null
	private emoteTooltipPointerMoveHandler: ((evt: PointerEvent) => void) | null = null
	private emoteTooltipTimeout: number | null = null

	protected elm: {
		chatMessagesContainer: HTMLElement | null
		replyMessageWrapper: HTMLElement | null
		submitButton: HTMLElement | null
		originalSubmitButton: HTMLElement | null
		textField: HTMLElement | null
		timersContainer: HTMLElement | null
	} = {
		chatMessagesContainer: null,
		replyMessageWrapper: null,
		submitButton: null,
		originalSubmitButton: null,
		textField: null,
		timersContainer: null
	}

	private stickyScroll = true
	protected maxMessageLength = 500
	private queuedChatMessages: HTMLElement[] = []

	constructor(rootContext: RootContext, session: Session) {
		super(rootContext, session)
	}

	private subscribeRootEvent(
		event: string,
		callback: Function,
		triggerOnExistingEvent = false,
		once = false
	) {
		this.rootContext.eventBus.subscribe(event, callback, triggerOnExistingEvent, once)
		this.rootEventBusSubscriptions.push({ event, callback })
	}

	private unsubscribeAllRootEvents() {
		const rootEventBus = this.rootContext.eventBus
		for (const { event, callback } of this.rootEventBusSubscriptions) {
			rootEventBus.unsubscribe(event, callback)
		}
		this.rootEventBusSubscriptions = []
	}

	async loadInterface() {
		info('KICK', 'UI', 'Creating user interface..')

		super.loadInterface()

		const { abortController } = this
		const { settingsManager, eventBus: rootEventBus } = this.rootContext
		const { channelData, eventBus } = this.session
		const { channelId } = channelData
		const abortSignal = abortController.signal

		this.loadAnnouncements()
		this.loadSettings()
		this.loadDocumentPatches()
		rootEventBus.subscribe('ntv.settings.loaded', this.loadStylingVariables.bind(this), true, true)

		this.loadEmoteMenuButton()
		this.loadQuickEmotesHolder()
		this.loadCelebrationsBehaviour()
		this.loadInputBehaviour()

		const footerSelector = '#chatroom-footer > .z-common:not(.absolute)' //'#channel-chatroom > div > div > .z-common:not(.absolute)'

		// Wait for chat footer to load
		waitForElements([`${footerSelector}`], 15_000, abortSignal)
			.then(foundElements => {
				if (this.session.isDestroyed) return

				const [footerEl] = foundElements as HTMLElement[]
				footerEl.classList.add('kick__chat-footer')

				// Mutation observer to observe when kick__chat-footer class is removed from footerEl so we can reapply it
				this.footerObserver = new MutationObserver(mutations => {
					if (!footerEl.classList.contains('kick__chat-footer')) {
						footerEl.classList.add('kick__chat-footer')
					}
				})
				this.footerObserver.observe(footerEl, { attributes: true })

				// Initialize a container for the timers UI
				const timersContainer = document.createElement('div')
				timersContainer.id = 'ntv__timers-container'
				footerEl.append(timersContainer)
				this.elm.timersContainer = timersContainer
			})
			.catch(() => {})

		const chatMessagesContainerSelector = '#chatroom-messages > .no-scrollbar'

		// Wait for chat messages container to load
		waitForElements([chatMessagesContainerSelector], 15_000, abortSignal)
			.then(foundElements => {
				if (this.session.isDestroyed) return

				const [chatMessagesContainerEl] = foundElements as HTMLElement[]
				this.elm.chatMessagesContainer = chatMessagesContainerEl

				this.applyChatContainerClasses()

				// Kick's virtual scroller sometimes recovers sticky on its own
				// with a 1‑frame delay.  Compensating immediately would race with
				// that recovery and cause oscillation.  Instead, defer by 3 frames
				// and only act if the drift hasn't self‑corrected by then.
				{
					const scrollContainer = chatMessagesContainerEl.parentElement as HTMLElement
					let lastDist =
						scrollContainer.scrollHeight - scrollContainer.scrollTop - scrollContainer.clientHeight
					let lastSH = scrollContainer.scrollHeight
					const lastST = scrollContainer.scrollTop
					let pendingFrames = 0
					let pendingDrift = 0

					// Tracks recent scrollTop values.  When the virtual scroller
					// oscillates scrollTop alternates rapidly between two positions
					// (e.g. 10915 ↔ 10936, Δ≈21 px every ~3 rAF frames).
					const oscHistory: number[] = [] // ring buffer, last 12 scrollTop samples
					let oscFrameCount = 0 // total rAF frames since init
					let oscLastLogAt = -999 // frame# of last oscillation log (throttle)
					const OSC_WINDOW = 12 // samples to inspect
					const OSC_MIN_SWINGS = 6 // direction changes needed to confirm oscillation

					const compensateDrift = () => {
						const st = scrollContainer.scrollTop
						const sh = scrollContainer.scrollHeight
						const ch = scrollContainer.clientHeight
						const dist = sh - st - ch
						const drift = dist - lastDist

						// Oscillation detection
						oscFrameCount++
						oscHistory.push(st)
						if (oscHistory.length > OSC_WINDOW) oscHistory.shift()

						if (oscHistory.length >= OSC_WINDOW) {
							let swings = 0
							let prevDir = 0
							for (let i = 1; i < oscHistory.length; i++) {
								const dir = Math.sign(oscHistory[i] - oscHistory[i - 1])
								if (dir !== 0 && dir !== prevDir) {
									swings++
									prevDir = dir
								}
							}
							// Oscillation confirmed: scrollTop changed direction at
							// least OSC_MIN_SWINGS times in the last OSC_WINDOW frames
							if (swings >= OSC_MIN_SWINGS) {
								// Throttle: log at most once every 60 frames (~1 s)
								if (oscFrameCount - oscLastLogAt > 60) {
									oscLastLogAt = oscFrameCount
									const range = Math.max(...oscHistory) - Math.min(...oscHistory)
									log(
										'KICK',
										'DIAG',
										`OSCILLATION  swings=${swings}/${OSC_WINDOW}frames  range=${range}px  ` +
											`scrollT=${st}  dist=${dist}  sh=${sh}  ch=${ch}` +
											`  pattern=${oscHistory.slice(-6).join('→')}`
									)

									// Break the oscillation by forcing scroll down by the
									// observed swing amplitude, the scroller should settle
									// after one nudge.
									const amplitude = range > 0 ? range : 20
									scrollContainer.scrollTop += amplitude
									// Flush state so compensateDrift doesn't fight the nudge
									lastDist = scrollContainer.scrollHeight - scrollContainer.scrollTop - ch
									lastSH = scrollContainer.scrollHeight
									pendingFrames = 0
									pendingDrift = 0
								}
							}
						}

						if (lastDist === 0 && drift > 0 && sh > lastSH) {
							// Drift detected, start defer countdown
							pendingDrift = drift
							pendingFrames = 3
						} else if (pendingFrames > 0) {
							pendingFrames--
							if (pendingFrames === 0 && dist > 0) {
								// Kick didn't self‑correct, compensate now
								scrollContainer.scrollTop += pendingDrift
								lastDist = scrollContainer.scrollHeight - scrollContainer.scrollTop - ch
								lastSH = scrollContainer.scrollHeight
								pendingDrift = 0
								requestAnimationFrame(compensateDrift)
								return
							} else if (dist < 3) {
								// Kick self‑corrected, cancel compensation
								pendingFrames = 0
								pendingDrift = 0
							}
						}

						lastDist = dist
						lastSH = sh
						requestAnimationFrame(compensateDrift)
					}
					requestAnimationFrame(compensateDrift)
				}

				this.domEventManager.addEventListener(chatMessagesContainerEl, 'copy', evt => {
					this.clipboard.handleCopyEvent(evt as ClipboardEvent)
				})

				// Render emotes in chat when providers are loaded
				eventBus.subscribe(
					'ntv.providers.loaded',
					this.loadChatMesssageRenderingBehaviour.bind(this),
					true
				)

				// TODO due overhaul
				this.observeChatMessages(chatMessagesContainerEl)
				// this.loadScrollingBehaviour()

				if (channelData.isVod) {
					this.loadVodBehaviour()
				} else {
					this.observePinnedMessage().catch((err: Error) =>
						error('KICK', 'UI', 'Failed to observe pinned messages', err)
					)
					this.observeChatEntriesForDeletionEvents()
				}

				// Temporary hack to detect when our elements got removed
				//  so we can reload the session to reinitialize the UI.
				// This is primarily needed when switching from desktop to mobile view and back.
				this.reloadUIhackInterval = setInterval(() => {
					if (this.session.isDestroyed) {
						clearInterval(this.reloadUIhackInterval!)
						return
					}
					if (!chatMessagesContainerEl.isConnected) {
						info(
							'KICK',
							'UI',
							'Chat messages container got removed. Reloading session to reinitialize UI.'
						)
						this.destroy()
						this.session.eventBus.publish('ntv.session.reload')
					}
				}, 500)
			})
			.catch(() => {})

		// Wait for video player and chat messages container to load
		waitForElements(['#video-player', chatMessagesContainerSelector], 15000, abortSignal)
			.then(foundElements => {
				if (this.session.isDestroyed) return

				this.loadTheatreModeBehaviour()
			})
			.catch(() => {})

		// Inject or send emote to chat on emote click
		eventBus.subscribe(
			'ntv.ui.emote.click',
			({ emoteHid, sendImmediately }: { emoteHid: string; sendImmediately?: boolean }) => {
				assertArgDefined(emoteHid)

				if (sendImmediately && !this.isReplyingToMessage()) {
					this.sendEmoteToChat(emoteHid)
				} else {
					this.inputController?.contentEditableEditor.insertEmote(emoteHid)
				}
			}
		)

		// Submit input to chat
		eventBus.subscribe('ntv.input_controller.submit', (data: any) =>
			this.submitInput(false, data?.dontClearInput)
		)

		// Show moderator quick actions on chat messages
		this.subscribeRootEvent(
			'ntv.settings.change.moderators.chat.show_quick_actions',
			({ value, prevValue }: { value?: string; prevValue?: string }) => {
				Array.from(document.getElementsByClassName('ntv__chat-message')).forEach((el: Element) => {
					el.classList.toggle('ntv__chat-message--show-quick-actions', !!value)
				})
			}
		)

		// Set chat show message timestamps
		this.subscribeRootEvent(
			'ntv.settings.change.chat.messages.show_timestamps',
			({ value, prevValue }: { value?: string; prevValue?: string }) => {
				document
					.querySelector('.ntv__chat-messages-container')
					?.classList.toggle('ntv__show-message-timestamps', !!value)
			}
		)

		// Set chat smooth scrolling mode
		this.subscribeRootEvent(
			'ntv.settings.change.chat.behavior.smooth_scrolling',
			({ value, prevValue }: { value?: string; prevValue?: string }) => {
				document
					.querySelector('.ntv__chat-messages-container')
					?.classList.toggle('ntv__smooth-scrolling', !!value)
			}
		)

		this.subscribeRootEvent(
			'ntv.settings.change.moderators.chat.show_quick_actions',
			({ value, prevValue }: { value?: string; prevValue?: string }) => {
				//* Not respecting chatroomContainerSelector on purpose here because vods reverse the order of chat messages resulting in alternating background not working as expected
				document
					.querySelector('.ntv__chat-messages-container')
					?.classList.toggle('ntv__alternating-background', !!value)
			}
		)

		// Add alternating background color to chat messages
		this.subscribeRootEvent(
			'ntv.settings.change.chat.messages.alternating_background',
			({ value, prevValue }: { value?: string; prevValue?: string }) => {
				//* Not respecting chatroomContainerSelector on purpose here because vods reverse the order of chat messages resulting in alternating background not working as expected
				document
					.querySelector('.ntv__chat-messages-container')
					?.classList.toggle('ntv__alternating-background', !!value)
			}
		)

		// Add seperator lines to chat messages
		this.subscribeRootEvent(
			'ntv.settings.change.chat.messages.seperators',
			({ value, prevValue }: { value?: string; prevValue?: string }) => {
				Array.from(document.getElementsByClassName('ntv__chat-message')).forEach((el: Element) => {
					if (prevValue !== 'none') el.classList.remove(`ntv__chat-message--seperator-${prevValue}`)
					if (value !== 'none') el.classList.add(`ntv__chat-message--seperator-${value}`)
				})
			}
		)

		// Chat messages spacing settings change
		this.subscribeRootEvent(
			'ntv.settings.change.chat.messages.spacing',
			({ value, prevValue }: { value?: string; prevValue?: string }) => {
				Array.from(document.getElementsByClassName('ntv__chat-message')).forEach((el: Element) => {
					if (value === 'none' && prevValue !== 'none')
						el.classList.remove(`ntv__chat-message--${prevValue}`)
					if (value !== 'none' && prevValue === 'none') el.classList.add(`ntv__chat-message--${value}`)
				})
			}
		)

		// Chat messages style settings change
		this.subscribeRootEvent(
			'ntv.settings.change.chat.messages.style',
			({ value, prevValue }: { value?: string; prevValue?: string }) => {
				Array.from(document.getElementsByClassName('ntv__chat-message')).forEach((el: Element) => {
					if (prevValue !== 'none') el.classList.remove(`ntv__chat-message--theme-${prevValue}`)
					if (value !== 'none') el.classList.add(`ntv__chat-message--theme-${value}`)
				})
			}
		)

		// On sigterm signal, cleanup user interface
		eventBus.subscribe('ntv.session.destroy', this.destroy.bind(this))
		eventBus.subscribe('ntv.session.ui.restore_original', this.restoreOriginalUi.bind(this))
	}

	applyChatContainerClasses() {
		const settingsManager = this.rootContext.settingsManager
		const channelId = this.session.channelData.channelId

		const chatMessagesContainerEl = this.elm.chatMessagesContainer
		if (!chatMessagesContainerEl)
			return error('KICK', 'UI', 'Chat messages container not loaded for settings')

		chatMessagesContainerEl.classList.add('ntv__chat-messages-container')

		// Show timestamps for messages
		if (settingsManager.getSetting(channelId, 'chat.messages.show_timestamps')) {
			chatMessagesContainerEl.classList.add('ntv__show-message-timestamps')
		}

		// Add alternating background color to chat messages
		if (settingsManager.getSetting(channelId, 'chat.messages.alternating_background')) {
			chatMessagesContainerEl.classList.add('ntv__alternating-background')
		}

		if (settingsManager.getSetting(channelId, 'chat.behavior.smooth_scrolling')) {
			chatMessagesContainerEl.classList.add('ntv__smooth-scrolling')
		}
	}

	// TODO move methods like this to super class. this.elm.textfield event can be in contentEditableEditor
	async loadEmoteMenu() {
		if (!this.session.channelData.me.isLoggedIn) return
		if (!this.elm.textField) return error('KICK', 'UI', 'Text field not loaded for emote menu')

		const container = this.elm.textField.parentElement!.parentElement!.parentElement!
		this.emoteMenu = new EmoteMenuComponent(this.rootContext, this.session, container).init()

		this.elm.textField.addEventListener('click', this.emoteMenu.toggleShow.bind(this.emoteMenu, false))
	}

	async loadEmoteMenuButton() {
		const { abortController } = this
		const abortSignal = abortController.signal

		const footerSelector = '#chatroom-footer > .z-common:not(.absolute)' //'#channel-chatroom > div > div > .z-common:not(.absolute)'

		const footerBottomBarSelector = `${footerSelector} div:has(> button[aria-label="Chat settings"]), ${footerSelector} div.ml-auto.flex.items-center`

		// Wait for chat footer to load before we insert our component
		waitForElements([footerBottomBarSelector], 15_000, abortSignal)
			.then(foundElements => {
				if (this.session.isDestroyed) return

				const [kickFooterBottomBarEl] = foundElements as HTMLElement[]
				if (!kickFooterBottomBarEl)
					return error('KICK', 'UI', 'Footer submit button wrapper not found for emote menu button')

				const placeholder = document.createElement('div')
				kickFooterBottomBarEl.prepend(placeholder)

				this.emoteMenuButton = new EmoteMenuButtonComponent(
					this.rootContext,
					this.session,
					placeholder
				).init()

				// Observe footer for changes to reinsert our component if it gets removed
				let panicCounter = 0
				const resetPanicCounter = () => {
					panicCounter = 0
					this.emoteMenuButtonPanicResetTimeout = null
					log('KICK', 'UI', 'Emote menu button panic counter reset')
				}
				const schedulePanicReset = () => {
					if (this.emoteMenuButtonPanicResetTimeout) clearTimeout(this.emoteMenuButtonPanicResetTimeout)
					this.emoteMenuButtonPanicResetTimeout = window.setTimeout(resetPanicCounter, 5000) // 5s inactivity resets counter
				}
				const observer = (this.emoteMenuButtonObserver = new MutationObserver(mutations => {
					const emoteMenuButtonElement = this.emoteMenuButton?.element
					if (!emoteMenuButtonElement || emoteMenuButtonElement.isConnected) return

					if (panicCounter >= 20) {
						log('KICK', 'UI', 'Emote menu button panic limit reached, stopping observer')
						observer.disconnect()
						if (this.emoteMenuButtonPanicResetTimeout) {
							clearTimeout(this.emoteMenuButtonPanicResetTimeout)
							this.emoteMenuButtonPanicResetTimeout = null
						}
						setTimeout(() => {
							if (!this.session.isDestroyed) this.loadEmoteMenuButton()
						}, 4000)
						return
					}

					log('KICK', 'UI', 'Emote menu button got removed')

					const kickFooterBottomBarEl = document.querySelector(footerBottomBarSelector)
					if (!kickFooterBottomBarEl) return

					log('KICK', 'UI', 'Footer bottom bar found, reinjecting emote menu button..')

					kickFooterBottomBarEl.prepend(emoteMenuButtonElement)
					panicCounter++
					schedulePanicReset()
				}))

				observer.observe(kickFooterBottomBarEl.parentElement as HTMLElement, {
					childList: true,
					subtree: true
				})
			})
			.catch(() => {})
	}

	async loadQuickEmotesHolder() {
		const { settingsManager, eventBus: rootEventBus } = this.rootContext
		const { channelData } = this.session
		const { channelId } = channelData

		const { abortController } = this
		const abortSignal = abortController.signal

		const footerSelector = '#chatroom-footer > .z-common:not(.absolute)' //'#channel-chatroom > div > div > .z-common:not(.absolute)'
		const quickEmotesHolderSelector = '#quick-emotes-holder'

		const wrapperFunction = () => {
			waitForElements([footerSelector], 15_000, abortSignal)
				.then(foundElements => {
					if (this.session.isDestroyed) return

					const [kickFooterEl] = foundElements as HTMLElement[]

					waitForElements([quickEmotesHolderSelector], 10_000, abortSignal)
						.then(foundElements => {
							const [kickQuickEmotesHolderEl] = foundElements as HTMLElement[]

							const quickEmotesHolderEnabled = settingsManager.getSetting(
								channelId,
								'quick_emote_holder.enabled'
							)
							if (quickEmotesHolderEnabled) {
								const quickEmotesHolderPlaceholder = document.createElement('div')
								kickFooterEl.prepend(quickEmotesHolderPlaceholder)
								kickQuickEmotesHolderEl?.style.setProperty('display', 'none', 'important')

								this.quickEmotesHolder = new QuickEmotesHolderComponent(
									this.rootContext,
									this.session,
									quickEmotesHolderPlaceholder
								).init()

								// Observe container for changes to reinsert our component if it gets removed
								let panicCounter = 0
								const resetPanicCounter = () => {
									panicCounter = 0
									this.quickEmotesHolderPanicResetTimeout = null
								}
								const schedulePanicReset = () => {
									if (this.quickEmotesHolderPanicResetTimeout)
										clearTimeout(this.quickEmotesHolderPanicResetTimeout)
									this.quickEmotesHolderPanicResetTimeout = window.setTimeout(
										resetPanicCounter,
										5000
									)
								}
								const observer = (this.quickEmotesHolderObserver = new MutationObserver(mutations => {
									const quickEmotesHolderElement = this.quickEmotesHolder?.element
									if (!quickEmotesHolderElement || quickEmotesHolderElement.isConnected) return

									if (panicCounter >= 20) {
										log('KICK', 'UI', 'Quick emote holder panic limit reached, stopping observer')
										observer.disconnect()
										if (this.quickEmotesHolderPanicResetTimeout) {
											clearTimeout(this.quickEmotesHolderPanicResetTimeout)
											this.quickEmotesHolderPanicResetTimeout = null
										}
										return
									}

									log('KICK', 'UI', 'Quick emote holder got removed')

									const kickFooterEl = document.querySelector(footerSelector)
									if (!kickFooterEl) return

									log('KICK', 'UI', 'Footer emote holder found, reinjecting quick emote holder..')

									kickFooterEl.prepend(quickEmotesHolderElement)

									if (this.celebrationsContainerEl) {
										quickEmotesHolderElement.after(this.celebrationsContainerEl)
									}

									panicCounter++
									schedulePanicReset()
								}))

								observer.observe(kickFooterEl as HTMLElement, {
									childList: true
								})
							}
						})
						.catch(() => {})
				})
				.catch(() => {})
		}

		wrapperFunction()

		this.subscribeRootEvent(
			'ntv.settings.change.quick_emote_holder.enabled',
			({ value, prevValue }: any) => {
				if (this.session.isDestroyed) return

				this.quickEmotesHolder?.destroy()

				if (value) {
					wrapperFunction()
				} else {
					this.quickEmotesHolder = null
					const kickQuickEmotesHolderEl = document.querySelector(
						quickEmotesHolderSelector
					) as HTMLElement | null
					kickQuickEmotesHolderEl?.style.removeProperty('display')
				}
			}
		)
	}

	loadAnnouncements() {
		const rootContext = this.rootContext
		if (!rootContext) throw new Error('Root context is not initialized.')
		const { announcementService, eventBus: rootEventBus } = rootContext

		const showAnnouncements = () => {
			/**
			 * Previously used announcement IDs
			 * - website_overhaul_sept_2024
			 * - website_overhaul_sept_2024_update
			 * - old_popout_chatroom
			 * -
			 */
			// Current page is the old popout chatroom page, advise users not to use this URL hack
			if (window.location.pathname.split('/')[2] === 'chatroom') {
				const newURL = `popout/${window.location.pathname.split('/')[1]}/chat`
				announcementService.registerAnnouncement({
					id: 'old_popout_chatroom',
					message: `
						<h2>⚠️ <strong>Outdated Chatroom Warning</strong> ⚠️</h2>
						<p>Uh-oh.. Looks like you found the old popout chatroom page from before the Kick 2.0 website update.</p>
						<p>This page uses the old Kick layout and is no longer compatible with NTV. You can find the new popout chatroom page here: <a href='//kick.com/${newURL}'>kick.com/${newURL}</a></p>
					`
				})
				if (announcementService.hasAnnouncement('old_popout_chatroom')) {
					setTimeout(() => {
						announcementService.displayAnnouncement('old_popout_chatroom')
					}, 1000)
				}
			}
		}

		this.subscribeRootEvent(
			'ntv.settings.loaded',
			() => {
				document.addEventListener('DOMContentLoaded', showAnnouncements)
				if (document.readyState === 'complete' || document.readyState === 'interactive')
					showAnnouncements()
			},
			true
		)
	}

	loadSettings() {
		const { settingsManager } = this.rootContext
		const { eventBus, channelData } = this.session
		const channelId = channelData.channelId

		const firstMessageHighlightColor = settingsManager.getSetting(
			channelId,
			'chat.messages.highlight_color'
		)
		if (firstMessageHighlightColor) {
			const rgb = hex2rgb(firstMessageHighlightColor)
			document.documentElement.style.setProperty(
				'--ntv-background-highlight-accent-1',
				`rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, 0.8)`
			)
		}

		eventBus.subscribe(
			'ntv.settings.change.chat.messages.highlight_color',
			({ value, prevValue }: { value?: string; prevValue?: string }) => {
				if (!value) return
				const rgb = hex2rgb(value)
				document.documentElement.style.setProperty(
					'--ntv-background-highlight-accent-1',
					`rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, 0.8)`
				)
			}
		)
	}

	loadStylingVariables() {
		const { settingsManager, eventBus: rootEventBus } = this.rootContext
		const { channelData, eventBus } = this.session
		const channelId = channelData.channelId

		// Chat message font size
		const messageFontSize = settingsManager.getSetting(channelId, 'chat.messages.font_size') || '13px'
		document.documentElement.style.setProperty('--ntv-chat-message-font-size', messageFontSize)

		this.subscribeRootEvent(
			'ntv.settings.change.chat.messages.font_size',
			({ value }: { value?: string }) => {
				if (!value) return
				document.documentElement.style.setProperty('--ntv-chat-message-font-size', value)
			}
		)

		// Chat message spacing
		const messageSpacing = settingsManager.getSetting(channelId, 'chat.messages.spacing') || '0'
		document.documentElement.style.setProperty('--ntv-chat-message-spacing', messageSpacing)

		this.subscribeRootEvent(
			'ntv.settings.change.chat.messages.spacing',
			({ value }: { value?: string }) => {
				if (!value) return
				document.documentElement.style.setProperty('--ntv-chat-message-spacing', value)
			}
		)

		// Emote size
		const emoteSize = settingsManager.getSetting(channelId, 'chat.messages.emotes.size') || '28px'
		document.documentElement.style.setProperty('--ntv-chat-message-emote-size', emoteSize)

		this.subscribeRootEvent(
			'ntv.settings.change.chat.messages.emotes.size',
			({ value }: { value?: string }) => {
				if (!value) return
				document.documentElement.style.setProperty('--ntv-chat-message-emote-size', value)
			}
		)

		// Emote overlap
		const setEmoteOverlap = (settingValue: number) => {
			const overlapValue = ['0', '0.2em', '0.3em', '0.4em'][settingValue] || '0.4em'
			// const overlapCompensationValue = ['0', '0.2em', '0.25em', '0.3em'][settingValue] || '0.3em'
			document.documentElement.style.setProperty('--ntv-chat-message-emote-overlap', '-' + overlapValue)
			document.documentElement.style.setProperty(
				'--ntv-chat-message-emote-overlap-compensation',
				overlapValue
			)
		}

		const emoteOverlap = settingsManager.getSetting(channelId, 'chat.messages.emotes.overlap') || 3
		setEmoteOverlap(emoteOverlap)
		this.subscribeRootEvent(
			'ntv.settings.change.chat.messages.emotes.overlap',
			({ value }: { value?: number }) => {
				if (value === undefined) return
				setEmoteOverlap(value)
			}
		)
	}

	async loadInputBehaviour() {
		if (!this.session.channelData.me.isLoggedIn) return
		if (this.session.channelData.isVod) return

		const { abortController } = this
		const abortSignal = abortController.signal

		// Wait for text input & submit button to load
		const footerSelector = '#chatroom-footer > .z-common:not(.absolute)' //'#channel-chatroom > div > div > .z-common:not(.absolute)'
		const editorInputSelector = '#channel-chatroom .editor-input[contenteditable]'

		const foundInputElements = await waitForElements([editorInputSelector], 15_000, abortSignal).catch(
			() => undefined
		)

		if (this.session.isDestroyed)
			return error('KICK', 'UI', 'Session destroyed before input element could be loaded')
		if (!foundInputElements || !foundInputElements.length)
			return error('KICK', 'UI', 'Input element not found')

		const [kickTextFieldEl] = foundInputElements as HTMLElement[]

		// Cleanup any remaining NTV elements from previous sessions
		Array.from(document.getElementsByClassName('ntv__message-input__wrapper')).forEach(el => el.remove())
		Array.from(document.getElementsByClassName('ntv__message-input')).forEach(el => el.remove())

		document.querySelectorAll('.ntv__message-input__wrapper').forEach(el => el.remove())
		document.querySelectorAll('.ntv__message-input').forEach(el => el.remove())

		const textFieldEl = (this.elm.textField = document.createElement('div'))
		textFieldEl.id = 'ntv__message-input'
		textFieldEl.tabIndex = 0
		textFieldEl.contentEditable = 'true'
		textFieldEl.spellcheck = true
		textFieldEl.setAttribute('placeholder', 'Send a message')
		textFieldEl.setAttribute('enterkeyhint', 'send')
		textFieldEl.setAttribute('role', 'textbox')

		const textFieldWrapperEl = parseHTML(
			`<div class="ntv__message-input__wrapper" data-char-limit="${this.maxMessageLength}"></div>`,
			true
		) as HTMLElement

		textFieldWrapperEl.append(textFieldEl)

		kickTextFieldEl.parentElement!.after(textFieldWrapperEl)
		if (document.activeElement === kickTextFieldEl) textFieldEl.focus()

		const sendMessageRateLimitProgressBar = new RateLimitProgressBarComponent().init()
		kickTextFieldEl.parentElement!.parentElement!.parentElement!.append(
			sendMessageRateLimitProgressBar.element
		)
		this.sendMessageRateLimitProgressBar = sendMessageRateLimitProgressBar

		// const moderatorChatIdentityBadgeIconEl = document.querySelector('.chat-input-wrapper .chat-input-icon')
		// if (moderatorChatIdentityBadgeIconEl) textFieldEl.before(moderatorChatIdentityBadgeIconEl)

		// document.getElementById('chatroom')?.classList.add('ntv__hide-chat-input')

		const inputController = (this.inputController = new InputController(
			this.rootContext,
			this.session,
			{
				clipboard: this.clipboard,
				submitButtonPriorityEventTarget: this.submitButtonPriorityEventTarget
			},
			textFieldEl
		))
		inputController.initialize()
		inputController.loadInputCompletionBehaviour()
		inputController.loadChatHistoryBehaviour()

		this.loadSubmitButtonBehaviour()
		this.loadInputStatusBehaviour()
		this.loadEmoteMenu()

		this.session.eventBus.subscribe('ntv.input_controller.character_count', ({ value }: any) => {
			if (value > this.maxMessageLength) {
				textFieldWrapperEl.setAttribute('data-char-count', value)
				textFieldWrapperEl.classList.add('ntv__message-input__wrapper--char-limit-reached')
				textFieldWrapperEl.classList.remove('ntv__message-input__wrapper--char-limit-close')
			} else if (value > this.maxMessageLength * 0.8) {
				textFieldWrapperEl.setAttribute('data-char-count', value)
				textFieldWrapperEl.classList.add('ntv__message-input__wrapper--char-limit-close')
				textFieldWrapperEl.classList.remove('ntv__message-input__wrapper--char-limit-reached')
			} else {
				textFieldWrapperEl.removeAttribute('data-char-count')
				textFieldWrapperEl.classList.remove(
					'ntv__message-input__wrapper--char-limit-reached',
					'ntv__message-input__wrapper--char-limit-close'
				)
			}
		})

		this.session.eventBus.subscribe(
			KICK_EVENT_SEND_MESSAGE_RATE_LIMIT_UPDATE,
			(state: RateLimiterState) => {
				const isCoolingDown = state.isCoolingDown && state.remainingMs > 0

				textFieldWrapperEl.classList.toggle(
					'ntv__message-input__wrapper--rate-limit-active',
					isCoolingDown
				)
				sendMessageRateLimitProgressBar.update(state)
			},
			true
		)

		// // Ignore control keys that are not used for typing
		const ignoredKeys: { [key: string]: boolean } = {
			ArrowUp: true,
			ArrowDown: true,
			ArrowLeft: true,
			ArrowRight: true,
			Control: true,
			Shift: true,
			Alt: true,
			Meta: true,
			Home: true,
			End: true,
			PageUp: true,
			PageDown: true,
			Insert: true,
			Delete: true,
			Tab: true,
			Escape: true,
			Enter: true,
			Backspace: true,
			CapsLock: true,
			ContextMenu: true,
			F1: true,
			F2: true,
			F3: true,
			F4: true,
			F5: true,
			F6: true,
			F7: true,
			F8: true,
			F9: true,
			F10: true,
			F11: true,
			F12: true,
			PrintScreen: true,
			ScrollLock: true,
			Pause: true,
			NumLock: true
		}

		// If started typing with focus not on chat input, focus on chat input
		if (!this.session.channelData.isVod) {
			const hasStealFocus = () =>
				this.rootContext.settingsManager.getSetting(
					this.session.channelData.channelId,
					'chat.input.steal_focus'
				)

			this.domEventManager.addEventListener(document.body, 'keydown', (evt: KeyboardEvent) => {
				if (
					evt.ctrlKey ||
					evt.altKey ||
					evt.metaKey ||
					ignoredKeys[evt.key] ||
					!hasStealFocus() ||
					inputController.isShowingInputCompletorNavListWindow() ||
					document.activeElement?.tagName === 'INPUT' ||
					document.activeElement?.getAttribute('contenteditable') ||
					(<HTMLElement>evt.target)?.hasAttribute('capture-focus') ||
					!inputController.contentEditableEditor.isEnabled() ||
					document.getElementById('modal-content')
				) {
					return
				}

				textFieldEl.focus()
				this.inputController?.contentEditableEditor.forwardEvent(evt)
			})
		}

		// Observe for changes to reinsert our components if they get removed
		let panicCounter = 0
		const resetPanicCounter = () => {
			panicCounter = 0
			this.inputComponentPanicResetTimeout = null
		}
		const schedulePanicReset = () => {
			if (this.inputComponentPanicResetTimeout) clearTimeout(this.inputComponentPanicResetTimeout)
			this.inputComponentPanicResetTimeout = window.setTimeout(resetPanicCounter, 5000)
		}
		const observer = (this.inputComponentObserver = new MutationObserver(mutations => {
			if (panicCounter >= 25) {
				log('KICK', 'UI', 'Emote menu button panic limit reached, stopping observer')
				observer.disconnect()
				if (this.inputComponentPanicResetTimeout) {
					clearTimeout(this.inputComponentPanicResetTimeout)
					this.inputComponentPanicResetTimeout = null
				}
				return
			}

			if (!textFieldWrapperEl.isConnected) {
				log('KICK', 'UI', 'Text field got removed')

				const kickTextFieldEl = document.querySelector(editorInputSelector)
				if (kickTextFieldEl) {
					log('KICK', 'UI', 'Footer text field found, reinjecting text field..')
					kickTextFieldEl.parentElement!.before(textFieldWrapperEl)
					panicCounter++
					schedulePanicReset()
				}
			}
		}))

		observer.observe(document.querySelector(footerSelector)!, { childList: true, subtree: true })
	}

	async loadSubmitButtonBehaviour() {
		if (!this.session.channelData.me.isLoggedIn) return
		if (this.session.channelData.isVod) return

		const { abortController, inputController } = this
		const abortSignal = abortController.signal

		if (!inputController)
			return log('KICK', 'UI', 'Input controller not initialized for submit button behaviour')

		// Wait for text input & submit button to load
		const footerSelector = '#chatroom-footer > .z-common:not(.absolute)' //'#channel-chatroom > div > div > .z-common:not(.absolute)'
		const submitButtonSelector = '#send-message-button'

		const foundInputElements = await waitForElements([submitButtonSelector], 15_000, abortSignal).catch(
			() => undefined
		)

		if (this.session.isDestroyed)
			return error('KICK', 'UI', 'Session destroyed before input elements could be loaded')
		if (!foundInputElements || !foundInputElements.length)
			return error('KICK', 'UI', 'Submit button element not found')

		const [kickSubmitButtonEl] = foundInputElements as HTMLElement[]

		//////////////////////////////////////
		//====// Proxy Submit Button //====//
		Array.from(document.getElementsByClassName('ntv__submit-button')).forEach(element => {
			element.remove()
		})

		const submitButtonEl = (this.elm.submitButton = kickSubmitButtonEl.cloneNode(true) as HTMLElement)
		submitButtonEl.removeAttribute('id')
		submitButtonEl.classList.add('ntv__submit-button')

		this.elm.originalSubmitButton = kickSubmitButtonEl
		kickSubmitButtonEl.before(submitButtonEl)

		// Kick hides its send button with zero width while the chat input is empty
		const kickSubmitButtonEmptyClasses = ['invisible', 'w-0', 'overflow-hidden', 'opacity-0']
		const syncSubmitButtonEmptyState = (isEmpty: boolean) => {
			for (const className of kickSubmitButtonEmptyClasses) {
				submitButtonEl.classList.toggle(className, isEmpty)
			}
		}
		syncSubmitButtonEmptyState(inputController.contentEditableEditor.isInputEmpty())

		submitButtonEl.addEventListener('click', event =>
			this.submitButtonPriorityEventTarget.dispatchEvent(event)
		)
		this.submitButtonPriorityEventTarget.addEventListener('click', 10, () => this.submitInput(false))

		inputController.addEventListener('is_empty', 10, (event: CustomEvent) => {
			syncSubmitButtonEmptyState(event.detail.isEmpty)
		})

		// Observe for changes to reinsert our components if they get removed
		let panicCounter = 0
		const resetPanicCounter = () => {
			panicCounter = 0
			this.submitButtonPanicResetTimeout = null
		}
		const schedulePanicReset = () => {
			if (this.submitButtonPanicResetTimeout) clearTimeout(this.submitButtonPanicResetTimeout)
			this.submitButtonPanicResetTimeout = window.setTimeout(resetPanicCounter, 5000)
		}
		const observer = (this.submitButtonObserver = new MutationObserver(mutations => {
			if (panicCounter >= 25) {
				log('KICK', 'UI', 'Emote menu button panic limit reached, stopping observer')
				observer.disconnect()
				if (this.submitButtonPanicResetTimeout) {
					clearTimeout(this.submitButtonPanicResetTimeout)
					this.submitButtonPanicResetTimeout = null
				}
				return
			}

			if (!submitButtonEl.isConnected) {
				log('KICK', 'UI', 'Submit button got removed')

				const kickSubmitButtonEl = document.querySelector(submitButtonSelector)
				if (kickSubmitButtonEl) {
					log('KICK', 'UI', 'Footer bottom bar found, reinjecting emote menu button..')

					this.elm.originalSubmitButton = kickSubmitButtonEl as HTMLElement
					kickSubmitButtonEl.before(submitButtonEl)
					syncSubmitButtonEmptyState(inputController.contentEditableEditor.isInputEmpty())
					panicCounter++
					schedulePanicReset()
				}
			}
		}))

		observer.observe(document.querySelector(footerSelector)!, { childList: true, subtree: true })
	}

	loadScrollingBehaviour() {
		const chatMessagesContainerEl = this.elm.chatMessagesContainer
		if (!chatMessagesContainerEl)
			return error('KICK', 'UI', 'Chat messages container not loaded for scrolling behaviour')

		// Scroll is sticky by default
		if (this.stickyScroll) chatMessagesContainerEl.parentElement?.classList.add('ntv__sticky-scroll')

		// Enable sticky scroll when user scrolls to bottom
		this.domEventManager.addEventListener(
			chatMessagesContainerEl,
			'scroll',
			evt => {
				// log('KICK', 'UI', 'Scroll event', evt)
				if (!this.stickyScroll) {
					// Calculate if user has scrolled to bottom and set sticky scroll to true
					const target = evt.target as HTMLElement
					const isAtBottom = (target.scrollHeight || 0) - target.scrollTop <= target.clientHeight + 15

					if (isAtBottom) {
						chatMessagesContainerEl.parentElement?.classList.add('ntv__sticky-scroll')
						target.scrollTop = 99999
						this.stickyScroll = true
					}
				}
			},
			{ passive: true }
		)

		// Disable sticky scroll when user scrolls up
		this.domEventManager.addEventListener(
			chatMessagesContainerEl,
			'wheel',
			evt => {
				// log('KICK', 'UI', 'Wheel event', evt)
				if (this.stickyScroll && evt.deltaY < 0) {
					chatMessagesContainerEl.parentElement?.classList.remove('ntv__sticky-scroll')
					this.stickyScroll = false
				}
			},
			{ passive: true }
		)
	}

	loadDocumentPatches() {
		const { settingsManager, eventBus: rootEventBus } = this.rootContext
		const channelId = this.session.channelData.channelId
		const abortSignal = this.abortController.signal

		waitForElements(['body > div[data-theatre]'], 10_000, abortSignal)
			.then(([containerEl]) => {
				const chatPositionModeSetting = settingsManager.getSetting(channelId, 'chat.position')
				if (chatPositionModeSetting && chatPositionModeSetting !== 'none') {
					containerEl.classList.add('ntv__chat-position--' + chatPositionModeSetting)
				}
			})
			.catch(() => {})

		this.subscribeRootEvent(
			'ntv.settings.change.chat.position',
			({ value, prevValue }: { value: string; prevValue?: string }) => {
				const containerEl = document.querySelector('body > div[data-theatre]')
				if (!containerEl) return error('KICK', 'UI', 'Theatre container not found')

				if (prevValue && prevValue !== 'none')
					containerEl.classList.remove('ntv__chat-position--' + prevValue)
				if (value && value !== 'none') containerEl.classList.add('ntv__chat-position--' + value)
			}
		)
	}

	loadTheatreModeBehaviour() {
		if (this.session.isDestroyed) return

		const { settingsManager, eventBus: rootEventBus } = this.rootContext
		const channelId = this.session.channelData.channelId
		const abortSignal = this.abortController.signal

		waitForElements(['body > div[data-theatre]'], 10_000, abortSignal)
			.then(([containerEl]) => {
				const chatPositionModeSetting = settingsManager.getSetting(channelId, 'chat.position')
				if (chatPositionModeSetting && chatPositionModeSetting !== 'none') {
					containerEl.classList.add('ntv__chat-position--' + chatPositionModeSetting)
				}

				const chatOverlayModeSetting = settingsManager.getSetting(
					channelId,
					'appearance.layout.overlay_chat'
				)
				if (chatOverlayModeSetting && chatOverlayModeSetting !== 'none') {
					containerEl.classList.add('ntv__theatre-overlay__mode')
					containerEl.classList.add(
						'ntv__theatre-overlay__mode--' + chatOverlayModeSetting.replaceAll('_', '-')
					)
				}

				const chatOverlayPositionSetting = settingsManager.getSetting(
					channelId,
					'appearance.layout.overlay_chat.position'
				)
				if (chatOverlayPositionSetting) {
					containerEl.classList.add(
						'ntv__theatre-overlay__position--' + chatOverlayPositionSetting.replaceAll('_', '-')
					)
				}

				const videoAlignmentModeSetting = settingsManager.getSetting(
					channelId,
					'appearance.layout.overlay_chat.video_alignment'
				)
				if (videoAlignmentModeSetting && videoAlignmentModeSetting !== 'none') {
					containerEl.classList.add(
						'ntv__theatre-overlay__video-alignment--' + videoAlignmentModeSetting.replaceAll('_', '-')
					)
				}
			})
			.catch(() => {})

		this.subscribeRootEvent(
			'ntv.settings.change.appearance.layout.overlay_chat',
			({ value, prevValue }: { value: string; prevValue?: string }) => {
				const containerEl = document.querySelector('body > div[data-theatre]')
				if (!containerEl) return error('KICK', 'UI', 'Theatre mode container not found')

				if (prevValue && prevValue !== 'none') {
					containerEl.classList.remove('ntv__theatre-overlay__mode--' + prevValue.replaceAll('_', '-'))
				}

				if (value && value !== 'none') {
					containerEl.classList.add('ntv__theatre-overlay__mode')
					containerEl.classList.add('ntv__theatre-overlay__mode--' + value.replaceAll('_', '-'))
				} else {
					containerEl.classList.remove('ntv__theatre-overlay__mode')
				}
			}
		)

		this.subscribeRootEvent(
			'ntv.settings.change.appearance.layout.overlay_chat.video_alignment',
			({ value, prevValue }: { value: string; prevValue?: string }) => {
				const containerEl = document.querySelector('body > div[data-theatre]')
				if (!containerEl) return error('KICK', 'UI', 'Theatre container not found')

				if (prevValue && prevValue !== 'none') {
					containerEl.classList.remove(
						'ntv__theatre-overlay__video-alignment--' + prevValue.replaceAll('_', '-')
					)
				}

				if (value && value !== 'none') {
					containerEl.classList.add(
						'ntv__theatre-overlay__video-alignment--' + value.replaceAll('_', '-')
					)
				}
			}
		)

		this.subscribeRootEvent(
			'ntv.settings.change.appearance.layout.overlay_chat.position',
			({ value, prevValue }: { value: string; prevValue?: string }) => {
				const containerEl = document.querySelector('body > div[data-theatre]')
				if (!containerEl) return error('KICK', 'UI', 'Theatre container not found')

				if (prevValue && prevValue !== 'none') {
					containerEl.classList.remove(
						'ntv__theatre-overlay__position--' + prevValue.replaceAll('_', '-')
					)
				}

				if (value && value !== 'none') {
					containerEl.classList.add('ntv__theatre-overlay__position--' + value.replaceAll('_', '-'))
				}
			}
		)
	}

	loadCelebrationsBehaviour() {
		const { settingsManager, eventBus: rootEventBus } = this.rootContext
		const { channelData } = this.session

		// channelData.me.celebrations = [
		// 	{
		// 		createdAt: '2024-01-08T21:29:07.268773Z',
		// 		deferred: false,
		// 		id: 'chceleb_AAAAAAAAAAAAAAAAAAAAAAA',
		// 		type: 'subscription_renewed',
		// 		metadata: {
		// 			streakMonths: 96,
		// 			totalMonths: 96
		// 		}
		// 	}
		// ]

		const { abortController } = this
		const abortSignal = abortController.signal

		// Wait for Kick's quick emotes holder to load before we insert our component
		waitForElements(['#quick-emotes-holder'], 10_000, abortSignal)
			.then(foundElements => {
				const [kickQuickEmotesHolderEl] = foundElements as HTMLElement[]

				const celebrationsContainerEl = document.createElement('div')
				celebrationsContainerEl.classList.add('ntv__celebrations')

				kickQuickEmotesHolderEl.parentElement!.after(celebrationsContainerEl)
				this.celebrationsContainerEl = celebrationsContainerEl

				const celebrations = channelData.me.celebrations
				if (!celebrations) return

				for (const celebration of celebrations) {
					if (celebration.type === 'subscription_renewed') {
						const months = celebration.metadata.totalMonths

						// Blatantly copy pasted because imminent NTV V2.0 reworks it anyway. Got to love how Tailwind classes make it unreadable garbage.
						// TODO: The celebration banner cards should change color based on months subbed.
						const celebrationEl = parseHTML(
							cleanupHTML(`
					<div class="ntv__celebration ntv__celebration--subscription-renewed relative flex min-h-[60px] flex-row flex-nowrap items-center justify-between gap-2 rounded p-2 text-black [&>svg]:fill-black mb-2" style="background-color: #ff9d00">
						<div class="flex h-full flex-row flex-nowrap items-center gap-2 empty:hidden shrink grow">
							<svg width="32" height="32" viewBox="0 0 32 32" class="size-6 shrink-0 grow-0 fill-black" fill="black" xmlns="http://www.w3.org/2000/svg" class="size-6 shrink-0 grow-0 fill-black"><path d="M5.00215 17.5057L12.6433 13.9772C13.2297 13.7058 13.7024 13.233 13.9737 12.6464L17.5011 5.00286L21.0285 12.6464C21.2998 13.233 21.7724 13.7058 22.3589 13.9772L30 17.5057L22.3589 21.0342C21.7724 21.3056 21.2998 21.7784 21.0285 22.365L17.5011 30.0085L13.9737 22.365C13.7024 21.7784 13.2297 21.3056 12.6433 21.0342L4.9934 17.5057H5.00215Z"></path><path d="M2 7.37587L5.29104 5.86117C5.54487 5.74735 5.74618 5.54597 5.85997 5.29207L7.37419 2L8.88842 5.29207C9.0022 5.54597 9.20352 5.74735 9.45735 5.86117L12.7484 7.37587L9.45735 8.89057C9.20352 9.0044 9.0022 9.20577 8.88842 9.45968L7.37419 12.7517L5.85997 9.46844C5.74618 9.21453 5.54487 9.01315 5.29104 8.89933L2 7.38463V7.37587Z"></path></svg>
							<div class="relative flex h-full grow flex-col justify-center">
								<span class="text-sm font-medium leading-5 absolute left-0">It's your ${months} month sub anniversary!</span>
							</div>
						</div>

						<div class="flex h-full flex-row flex-nowrap items-center gap-2 empty:hidden ml-auto shrink-0 grow-0">
							<button class="group inline-flex gap-1.5 items-center justify-center rounded font-semibold box-border relative transition-all betterhover:active:scale-[0.98] disabled:pointer-events-none select-none whitespace-nowrap [&_svg]:size-[1em] outline-transparent outline-2 outline-offset-2 focus-visible:outline-surface-fg-decorative text-white [&_svg]:fill-current focus-visible:bg-neutral-bg-default/40 disabled:opacity-30 px-3 py-1.5 text-sm bg-surface-bg-highest betterhover:hover:bg-surface-bg-default" dir="ltr">Share</button>
							<button class="group relative box-border flex shrink-0 grow-0 select-none items-center justify-center gap-2 whitespace-nowrap rounded font-semibold ring-0 transition-all focus-visible:outline-hidden active:scale-[0.95] disabled:pointer-events-none [&amp;_svg]:size-[1em] state-layer bg-transparent [&amp;_svg]:fill-current lg:data-[state=open]:bg-surface-bg-highest data-[state=active]:bg-surface-bg-highest size-8 text-sm leading-none text-black betterhover:hover:bg-black/10" data-state="closed" type="button" id="radix-_r_2p_" aria-haspopup="menu" aria-expanded="false"><svg data-ds-icon="MoreVertical" width="20" height="20" viewBox="0 0 20 20" xmlns="http://www.w3.org/2000/svg" fill="none" class="inline-block shrink-0"><path fill="currentColor" d="M10 6.67a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5m0 5.83a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5m0 5.83a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5"></path></svg></button>
						</div>
					</div>
				`),
							true
						) as HTMLElement

						const shareBtn = celebrationEl.querySelector('button') as HTMLButtonElement
						const hamburgerBtn = celebrationEl.querySelector('button:last-of-type') as HTMLButtonElement

						shareBtn.addEventListener('click', () => {
							log('KICK', 'UI', 'Share celebration button clicked')

							const kickFooterInputContainer = document.querySelector(
								'div:has(#quick-emotes-holder) ~ div:has(#chat-input-wrapper), #quick-emotes-holder ~ div:has(#chat-input-wrapper)'
							)
							if (!kickFooterInputContainer)
								return error('KICK', 'UI', 'Kick footer input container not found')

							kickFooterInputContainer.classList.add('kick__chat-input-container--share-celebration')

							this.celebrationData = {
								id: celebration.id
							}

							const channelName = this.session.channelData.channelName
							const textEl = parseHTML(
								cleanupHTML(`
						<span class="text-sm leading-5 font-medium" style="padding-top: 8px">Let <span class="font-bold">${channelName}</span> know you've been subbed for ${months} months</span>
						`),
								true
							) as HTMLElement
							kickFooterInputContainer.prepend(textEl)

							celebrationEl.querySelector('span')!.textContent = 'Share sub anniversary'
							celebrationEl.querySelector('& > div:last-of-type')!.remove()

							this.session.eventBus.subscribe(
								'ntv.ui.submitted_input',
								() => {
									log('KICK', 'UI', 'Submitted input', this.celebrationData)

									celebrationEl.remove()
									textEl.remove()
									kickFooterInputContainer.classList.remove(
										'kick__chat-input-container--share-celebration'
									)
								},
								false,
								true
							)
						})

						hamburgerBtn.addEventListener('click', () => {
							const menu = new VerticalMenuComponent(hamburgerBtn, [
								{
									label: 'Share later',
									value: 'share_later'
								},
								{
									label: 'Skip for this month',
									value: 'skip'
								}
							]).init()

							menu.addEventListener('action', evt => {
								const customEvent = evt as CustomEvent
								const action = customEvent.detail

								log('KICK', 'UI', 'Menu action', action)
								this.toastError(
									"This feature is not yet implemented. If you're willing to help do a couple tests for the sub anniversary so I can implement this feature, please reach out to us in the Discord server!"
								)
							})

							menu.addEventListener('close', evt => {
								delete this.celebrationData
							})
						})

						celebrationsContainerEl.append(celebrationEl)
					}
				}
			})
			.catch(() => {})
	}

	getMessageContentString(chatMessageEl: HTMLElement) {
		const messageNodes = Array.from(
			chatMessageEl.querySelectorAll('.chat-entry .chat-message-identity + span ~ span')
		)
		const messageContent = []
		for (const messageNode of messageNodes) {
			if (messageNode.textContent) messageContent.push(messageNode.textContent)
			else if (messageNode.querySelector('img')) {
				const emoteName = messageNode.querySelector('img')?.getAttribute('data-emote-name')
				if (emoteName) messageContent.push(emoteName)
			}
		}

		return messageContent.join(' ')
	}

	loadChatMesssageRenderingBehaviour() {
		const tps = 60
		const queue = this.queuedChatMessages

		const renderChatMessagesLoop = () => {
			const queueLength = queue.length

			if (queueLength) {
				// log('KICK', 'UI', 'Rendering chat messages..', queueLength)

				if (queueLength > 300) {
					log('KICK', 'UI', 'Chat message queue is too large, discarding overhead..', queueLength)
					queue.splice(queueLength - 1 - 300)
				}

				// Don't try to render many messages at once when chat is moving fast
				let messageChunkSize = 10
				if (queueLength > 100) {
					messageChunkSize = 3
				} else if (queueLength > 50) {
					messageChunkSize = 6
				}

				// Remove any messages that no longer exist in the DOM
				//  this is necessary when chat moves too fast.
				for (let i = queue.length - 1; i >= 0; i--) {
					const msgEl = queue[i]

					// If message element no longer exists, it means all messages after
					//  it have also been removed from the DOM, so we can safely
					//  splice the entire range out of the queue.
					if (!isElementInDOM(msgEl)) {
						// Take out all items from start up to index
						queue.splice(0, i)
						break
					}
				}

				// We render the newest messages first as theyre most likely to be visible
				// const queueSlice = queue.splice(queue.length - 1 - messageChunkSize)
				const queueSlice = queue.splice(0, messageChunkSize)

				for (const msgEl of queueSlice) {
					this.renderChatMessage(msgEl)
				}
			}

			setTimeout(() => {
				if (this.session.isDestroyed) return
				requestAnimationFrame(renderChatMessagesLoop)
			}, 1000 / tps)
		}

		renderChatMessagesLoop()

		// Additional cleanup loop to keep the queue size in check
		//  when inactive tab and requestAnimationFrame never fires.
		this.clearQueuedChatMessagesInterval = setInterval(() => {
			const queue = this.queuedChatMessages
			if (queue.length > 300) {
				log('KICK', 'UI', 'Chat message queue is too large, discarding overhead..', queue.length)
				queue.splice(queue.length - 1 - 300)
			}
		}, 4000)

		this.addExistingMessagesToQueue()
	}

	addExistingMessagesToQueue() {
		const enableChatRendering = this.rootContext.settingsManager.getSetting(
			this.session.channelData.channelId,
			'chat.behavior.enable_chat_rendering'
		)
		if (!enableChatRendering) return

		// Queue all existing chat messages for rendering
		const chatMessageEls = Array.from(this.elm.chatMessagesContainer?.children || [])
		if (chatMessageEls.length) {
			for (const chatMessageEl of chatMessageEls) {
				if (
					chatMessageEl.classList.contains('ntv__chat-message') ||
					chatMessageEl.classList.contains('ntv__chat-message--unrendered')
				)
					continue
				this.prepareMessageForRendering(chatMessageEl as HTMLElement)
				this.queuedChatMessages.push(chatMessageEl as HTMLElement)
			}
		}
	}

	observeChatMessages(chatMessagesContainerEl: HTMLElement) {
		const { settingsManager, eventBus: rootEventBus } = this.rootContext
		const channelId = this.session.channelData.channelId

		const emoteAddedCb = ({ actor, emote }: { actor: User; emote: Emote }) => {
			this.addEmoteEventChatMessage('emote_added', emote, actor.name)
		}

		const emoteRemovedCb = ({ actor, emote }: { actor: User; emote: Emote }) => {
			this.addEmoteEventChatMessage('emote_removed', emote, actor.name)
		}

		const chatEmoteUpdateMessagesSetting = settingsManager.getSetting(
			channelId,
			'chat.messages.emote_updates.enabled'
		)
		if (chatEmoteUpdateMessagesSetting) {
			this.session.eventBus.subscribe('ntv.channel.moderation.emote_added', emoteAddedCb)
			this.session.eventBus.subscribe('ntv.channel.moderation.emote_removed', emoteRemovedCb)
		}

		this.subscribeRootEvent(
			'ntv.settings.change.chat.messages.emote_updates.enabled',
			({ value, prevValue }: { value: string; prevValue?: string }) => {
				if (value && value !== 'none') {
					this.session.eventBus.subscribe('ntv.channel.moderation.emote_added', emoteAddedCb)
					this.session.eventBus.subscribe('ntv.channel.moderation.emote_removed', emoteRemovedCb)
				} else {
					this.session.eventBus.unsubscribe('ntv.channel.moderation.emote_added', emoteAddedCb)
					this.session.eventBus.unsubscribe('ntv.channel.moderation.emote_removed', emoteRemovedCb)
				}
			}
		)

		const scrollToBottom = () => (chatMessagesContainerEl.scrollTop = 99999)

		const loadObserver = () => {
			// Render emotes in chat when new messages are added
			const observer = (this.chatObserver = new MutationObserver(mutations => {
				mutations.forEach(mutation => {
					if (mutation.addedNodes.length) {
						for (const messageNode of mutation.addedNodes) {
							if (
								messageNode instanceof HTMLElement &&
								// Skip messages that have already been processed or queued
								!messageNode.classList.contains('ntv__chat-message') &&
								!messageNode.classList.contains('ntv__chat-message--unrendered')
							) {
								this.prepareMessageForRendering(messageNode as HTMLElement)
								this.queuedChatMessages.push(messageNode)
							}
						}
						// if (this.stickyScroll) {
						// 	// We need to wait for the next frame paint call to render before scrolling to bottom
						// 	window.requestAnimationFrame(scrollToBottom)
						// }
					}
				})
			}))
			observer.observe(chatMessagesContainerEl, { childList: true })
		}

		const enableChatRendering = settingsManager.getSetting(channelId, 'chat.behavior.enable_chat_rendering')
		if (enableChatRendering) {
			this.session.eventBus.subscribe('ntv.providers.loaded', () => loadObserver(), true)
		}

		this.subscribeRootEvent('ntv.settings.change.chat.behavior.enable_chat_rendering', ({ value }: any) => {
			if (this.session.isDestroyed) return

			if (this.chatObserver) {
				this.chatObserver.disconnect()
				this.chatObserver = null
			}

			if (value) loadObserver()
		})

		// Show emote tooltip with emote name. Use pointer events and a single shared tooltip
		const showTooltipImage = this.rootContext.settingsManager.getSetting(channelId, 'chat.tooltips.images')

		const removeEmoteTooltip = () => {
			if (this.currentEmoteTooltip) {
				this.currentEmoteTooltip.remove()
				this.currentEmoteTooltip = null
				this.currentEmoteTooltipTarget = null
			}

			if (this.emoteTooltipPointerMoveHandler) {
				document.removeEventListener('pointermove', this.emoteTooltipPointerMoveHandler)
				this.emoteTooltipPointerMoveHandler = null
			}

			if (this.emoteTooltipTimeout) {
				window.clearTimeout(this.emoteTooltipTimeout)
				this.emoteTooltipTimeout = null
			}
		}

		this.domEventManager.addEventListener(
			chatMessagesContainerEl,
			'pointerover',
			(evt: PointerEvent) => {
				if (this.currentEmoteTooltip) {
					removeEmoteTooltip()
				}

				const target = evt.target as HTMLElement
				if (
					target.tagName !== 'IMG' ||
					!target?.parentElement?.classList.contains('ntv__inline-emote-box')
				)
					return

				const emoteName = target.getAttribute('data-emote-name')
				if (!emoteName) return

				const tooltipEl = parseHTML(
					`<div class="ntv__emote-tooltip" data-emote-for="${escapeHTML(emoteName)}"><span class="ntv__emote-tooltip__title">${escapeHTML(emoteName)}</span></div>`,
					true
				) as HTMLElement

				const emote = this.session.emotesManager.getEmoteByName(emoteName)
				if (emote && emote.isZeroWidth) {
					const span = document.createElement('span')
					span.className = 'ntv__emote-tooltip__zero-width'
					span.textContent = 'Zero Width'
					tooltipEl.appendChild(span)
				}

				if (showTooltipImage) {
					if (emote) {
						const imageNode = parseHTML(
							this.session.emotesManager.getRenderableEmote(emote, '', true) as string,
							true
						) as HTMLElement

						imageNode.className = EMOTE_CLASSES.emote
						tooltipEl.prepend(imageNode)
					} else {
						const imgEl = target.cloneNode(true) as HTMLElement
						imgEl.className = EMOTE_CLASSES.emote
						imgEl.setAttribute('loading', 'lazy')
						imgEl.setAttribute('decoding', 'async')
						tooltipEl.prepend(imgEl)
					}
				}

				const rect = target.getBoundingClientRect()
				tooltipEl.style.left = `${rect.x + rect.width / 2}px`
				tooltipEl.style.top = `${rect.y}px`
				document.body.append(tooltipEl)

				this.currentEmoteTooltip = tooltipEl
				this.currentEmoteTooltipTarget = target

				// Use pointermove to detect when pointer leaves the original target or when DOM changes remove the emote
				this.emoteTooltipPointerMoveHandler = (moveEvt: PointerEvent) => {
					const elem = document.elementFromPoint(moveEvt.clientX, moveEvt.clientY) as HTMLElement | null
					if (!elem) return

					// If the pointer is no longer inside the emote target or its parent, remove tooltip
					if (
						elem === target ||
						target.contains(elem) ||
						elem === tooltipEl ||
						tooltipEl.contains(elem)
					) {
						return
					}

					removeEmoteTooltip()
				}

				document.addEventListener('pointermove', this.emoteTooltipPointerMoveHandler)

				// Fallback: if nothing detects pointer leaving (e.g., pointer capture or weird DOM), auto-remove after 5s
				this.emoteTooltipTimeout = window.setTimeout(() => removeEmoteTooltip(), 5000)
			},
			{ passive: true }
		)

		this.domEventManager.addEventListener(chatMessagesContainerEl, 'click', (evt: MouseEvent) => {
			const target = evt.target as HTMLElement

			// Insert emote in chat input when clicked
			if (target.tagName === 'IMG' && target?.parentElement?.classList.contains('ntv__inline-emote-box')) {
				const emoteHid = target.getAttribute('data-emote-hid')
				if (!emoteHid) return

				const emote = this.session.emotesManager.getEmote(emoteHid)
				if (
					emote &&
					(!emote.isSubscribersOnly ||
						(emote.isSubscribersOnly &&
							this.session.emotesManager.getEmoteSetByEmoteHid(emoteHid)?.isSubscribed))
				)
					this.inputController?.contentEditableEditor.insertEmote(emoteHid)
			}

			// Show user info modal when clicking usernames
			else if (target.tagName === 'SPAN') {
				evt.stopPropagation()

				if (!target.classList.contains('ntv__chat-message__username')) return

				const usernameEl = target
				const username =
					usernameEl?.getAttribute('ntv-username') ?? usernameEl.title ?? usernameEl.textContent
				const rect = usernameEl.getBoundingClientRect()
				const screenPosition = { x: rect.x, y: rect.y - 100 }
				if (username) this.handleUserInfoModalClick(username, screenPosition)
			}
		})
	}

	/**
	 * We unpack the Kick chat entries to our optimized format, however to be able to detect
	 *  when a chat entry is deleted we need to observe a preserved untouched original Kick chat entry.
	 *
	 * TODO eventually replace this completely by a new funnel where receive message deletion events over websocket.
	 */
	observeChatEntriesForDeletionEvents() {
		this.deletedChatEntryObserver = new MutationObserver(mutations => {
			mutations.forEach(mutation => {
				if (mutation.addedNodes.length && mutation.addedNodes[0] instanceof HTMLElement) {
					const addedNode = mutation.addedNodes[0]
					const chatMessageElement = addedNode.closest('.ntv__chat-message')! as HTMLElement

					// Native kick quick emote holder usage makes kick insert emotes after the message wrapper was rendered
					if (addedNode.hasAttribute('data-emote-id') || addedNode.hasAttribute('data-emote-name')) {
						return
					}

					if (!chatMessageElement || chatMessageElement.classList.contains('ntv__chat-message--deleted'))
						return

					chatMessageElement.classList.add('ntv__chat-message--deleted')

					const chatMessageInnerEl = chatMessageElement.querySelector('& > .ntv__chat-message__inner')!

					// For moderators Kick appends "(Deleted)"
					if (addedNode.className === 'line-through') {
						chatMessageInnerEl.append(
							parseHTML(`<span class="ntv__chat-message__part">(Deleted)</span>`, true)
						)
					}
					// For regular viewers we need to remove the message content and replace it with "Deleted by a moderator"
					else {
						Array.from(chatMessageElement.getElementsByClassName('ntv__chat-message__part')).forEach(
							node => node.remove()
						)

						const deletedMessageEl = document.createElement('span')
						deletedMessageEl.className = 'ntv__chat-message__part'
						deletedMessageEl.textContent = addedNode.textContent || 'Deleted by a moderator'

						chatMessageInnerEl.append(deletedMessageEl)
					}
				}
			})
		})
	}

	loadVodBehaviour() {
		log('KICK', 'UI', 'Loading VOD behaviour..')

		const chatroomParentContainerEl = document
			.getElementById('channel-chatroom')
			?.querySelector('& > div:has(#chatroom-messages)')
		if (!chatroomParentContainerEl) return error('KICK', 'UI', 'Chatroom container not found')

		this.addExistingMessagesToQueue()

		// The chatroom messages wrapper gets deleted when scrubbing the video player
		//  so we observe it and reload the chat UI when it gets re-added.
		this.vodChatroomObserver = new MutationObserver(mutations => {
			mutations.forEach(mutation => {
				if (mutation.addedNodes.length) {
					for (const node of mutation.addedNodes) {
						if (node instanceof HTMLElement && node.firstElementChild?.id === 'chatroom-messages') {
							log('KICK', 'UI', 'New chatroom messages container found, reloading chat UI..')

							const chatroomContainerEl = node.firstElementChild.querySelector('& > .no-scrollbar')
							this.elm.chatMessagesContainer = chatroomContainerEl as HTMLElement
							this.applyChatContainerClasses()

							this.chatObserver?.disconnect()
							this.observeChatMessages(chatroomContainerEl as HTMLElement)
						}
					}
				}
			})
		})

		this.vodChatroomObserver.observe(chatroomParentContainerEl, { childList: true })
	}

	async handleUserInfoModalClick(username: string, screenPosition?: { x: number; y: number }) {
		const userInfoModal = this.showUserInfoModal(username, screenPosition)

		const processKickUserProfileModal = async (
			userInfoModal: UserInfoModal,
			kickUserInfoModalContainerEl: HTMLElement
		) => {
			// User info modal was already destroyed before Kick modal had chance to load
			if (userInfoModal.isDestroyed()) {
				log('KICK', 'UI', 'User info modal is already destroyed, cleaning up Kick modal..')
				destroyKickModal(kickUserInfoModalContainerEl)
				return
			}

			userInfoModal.addEventListener('destroy', () => {
				log('KICK', 'UI', 'Destroying modal..')
				destroyKickModal(kickUserInfoModalContainerEl)
			})

			kickUserInfoModalContainerEl.style.display = 'none'
			kickUserInfoModalContainerEl.style.opacity = '0'

			const [giftSubButtonSvgPath] = await waitForTargetedElements(
				kickUserInfoModalContainerEl,
				['#user-identity button path[d^="M28.75 7.5L33.75 0H23.75L20"]'],
				20_000
			)

			const giftSubButton = giftSubButtonSvgPath?.closest('button')
			if (!giftSubButton) return

			// Gift sub button already exists
			connectGiftSubButtonInModal(userInfoModal, giftSubButton)
		}

		const connectGiftSubButtonInModal = (userInfoModal: UserInfoModal, giftSubButton: Element) => {
			// Watch for gift sub button clicks on our own user info modal and forward the events to the original gift sub button
			userInfoModal.addEventListener('gift_sub_click', () => {
				const event = new MouseEvent('click', { bubbles: true, cancelable: true })
				Object.defineProperty(event, 'target', { value: giftSubButton, enumerable: true })
				giftSubButton.dispatchEvent(event)
			})

			userInfoModal.enableGiftSubButton()
		}

		const destroyKickModal = (container: Element) => {
			const closeBtnEl = container?.querySelector('& > button.absolute.select-none')!
			const event = new MouseEvent('click', { bubbles: true, cancelable: true })
			Object.defineProperty(event, 'target', { value: closeBtnEl, enumerable: true })
			closeBtnEl?.dispatchEvent(event)
			// container?.remove() // <-- Still causes Kick to break in weird ways
		}

		// Has a Kick user profile modal already been loaded? We can use it immediately then.
		const kickUserProfileCards = Array.from(document.querySelectorAll('.base-floating-card.user-profile'))
		const kickUserInfoModalContainerEl = kickUserProfileCards.find(node =>
			findNodeWithTextContent(node, username)
		)

		if (kickUserInfoModalContainerEl) {
			// Double check username to make sure its the right user profile modal
			const usernameEl = kickUserInfoModalContainerEl.querySelector('a[rel="noreferrer"][title]')
			const usernameElText = usernameEl?.textContent
			if (!usernameElText || username !== usernameElText) return

			processKickUserProfileModal(userInfoModal, kickUserInfoModalContainerEl as HTMLElement)
		} else {
			// To hide the Kick user profile modal faster because waitForElements is slow
			const hideModalFaster = document.getElementById('user-identity')
			if (hideModalFaster) {
				hideModalFaster.style.display = 'none'
				hideModalFaster.style.opacity = '0'
			}

			// Double check username to make sure its the right user profile modal
			const [usernameEl] = await waitForElements(['#user-identity a[rel="noreferrer"][title]'], 20_000)
			const usernameElText = usernameEl?.textContent
			if (!usernameElText || username !== usernameElText) return

			const kickUserInfoModalContainerEl = document.getElementById('user-identity')
			if (!kickUserInfoModalContainerEl)
				return error('KICK', 'UI', 'Kick user profile modal container not found')

			processKickUserProfileModal(userInfoModal, kickUserInfoModalContainerEl)
		}
	}

	async observePinnedMessage() {
		const pinnedMessagesContainerSelector = '#channel-chatroom div:has(+ #chatroom-messages) > div'
		const pinnedMessageContentSelector = '[data-testid="pinned-message-content"]'

		const pinnedMessageContainerEl = document.querySelector(
			pinnedMessagesContainerSelector
		) as HTMLElement | null
		if (!pinnedMessageContainerEl)
			return error('KICK', 'UI', 'Pinned message container not found for observation')

		const renderPinnedMessageBody = (contentBodyEl: HTMLElement) => {
			// Cleanup old pinned messages
			Array.from(document.getElementsByClassName('ntv__pinned-message__content')).forEach(node => {
				node.remove()
			})

			this.renderPinnedMessageContent(contentBodyEl as HTMLElement)
		}

		this.session.eventBus.subscribe('ntv.providers.loaded', () => {
			const observer = (this.pinnedMessageObserver = new MutationObserver(mutations => {
				for (const mutation of mutations) {
					// Handle changes inside existing pinned message content
					const targetEl =
						mutation.target instanceof Element ? mutation.target : mutation.target.parentElement

					const existingContentEl = targetEl?.closest<HTMLElement>(pinnedMessageContentSelector)

					if (existingContentEl) {
						renderPinnedMessageBody(existingContentEl)
						return
					}

					// Handle newly inserted pinned messages, including nested wrappers
					if (mutation.type === 'childList') {
						for (const node of mutation.addedNodes) {
							if (!(node instanceof Element)) continue

							const contentBodyEl = node.matches(pinnedMessageContentSelector)
								? node
								: node.querySelector<HTMLElement>(pinnedMessageContentSelector)

							if (contentBodyEl) {
								renderPinnedMessageBody(contentBodyEl as HTMLElement)
								return
							}
						}
					}
				}
			}))

			observer.observe(pinnedMessageContainerEl, {
				childList: true,
				subtree: true,
				characterData: true
			})

			// Render an already existing pinned message
			const pinnedMessageContent = pinnedMessageContainerEl.querySelector<HTMLElement>(
				pinnedMessageContentSelector
			)

			if (pinnedMessageContent) {
				renderPinnedMessageBody(pinnedMessageContent)
			}
		})

		// Clicking on emotes in pinned message
		this.domEventManager.addEventListener(pinnedMessageContainerEl, 'click', evt => {
			const target = evt.target as HTMLElement
			if (target.tagName === 'IMG' && target?.parentElement?.classList.contains('ntv__inline-emote-box')) {
				const emoteHid = target.getAttribute('data-emote-hid')
				if (emoteHid) this.inputController?.contentEditableEditor.insertEmote(emoteHid)
			}
		})
	}

	prepareMessageForRendering(messageEl: HTMLElement) {
		const settingsManager = this.rootContext.settingsManager
		const channelData = this.session.channelData
		const channelId = channelData.channelId

		const settingStyle = settingsManager.getSetting(channelId, 'chat.messages.style')
		const settingSeperator = settingsManager.getSetting(channelId, 'chat.messages.seperators')
		const settingSpacing = settingsManager.getSetting(channelId, 'chat.messages.spacing')

		if (settingStyle && settingStyle !== 'none')
			messageEl.classList.add('ntv__chat-message--theme-' + settingStyle)

		if (settingSeperator && settingSeperator !== 'none')
			messageEl.classList.add(`ntv__chat-message--seperator-${settingSeperator}`)

		if (settingSpacing && settingSpacing !== 'none')
			messageEl.classList.add('ntv__chat-message--' + settingSpacing)

		if (channelData.me.isBroadcaster || channelData.me.isModerator || channelData.me.isSuperAdmin) {
			const settingModeratorQuickAction = settingsManager.getSetting(
				channelId,
				'moderators.chat.show_quick_actions'
			)

			if (settingModeratorQuickAction) {
				messageEl.classList.add('ntv__chat-message--show-quick-actions')
			}
		}

		messageEl.classList.add('ntv__chat-message', 'ntv__chat-message--unrendered')
	}

	addEmoteEventChatMessage(type: 'emote_added' | 'emote_removed', emote: Emote, actorName: string) {
		const { emotesManager } = this.session

		const messageTemplate = parseHTML(
			cleanupHTML(`
			<div class="ntv__event-message ntv__event-message--emote-update">
				<div class="ntv__event-message__inner">
					<span class="ntv__chat-message__part">Emote</span>
					<span class="ntv__chat-message__part">
						<div class="ntv__inline-emote-box">
							${emotesManager.getRenderableEmote(emote, '', true)}
						</div>
					</span>
					<span class="ntv__chat-message__part">got ${type === 'emote_added' ? 'added to' : 'removed from'} channel by ${escapeHTML(actorName)}</span>
				</div>
			</div>
		`)
		)

		// Kick makes it impossible to insert new messages, so we inject into an existing processed message instead
		const lastProcessedMessage = this.elm.chatMessagesContainer?.querySelector(
			'& > .ntv__chat-message:not(.ntv__chat-message--unrendered):last-of-type'
		) as HTMLElement | null

		if (!lastProcessedMessage) {
			log('KICK', 'UI', 'No processed chat message found to insert emote event message into')
			return
		}

		lastProcessedMessage.appendChild(messageTemplate)
	}

	/**
	 * Kick wraps every chat message in a Tailwind group container. This used to be
	 *  the unnamed `group` class but a Kick update renamed it to the named group
	 *  `group/message`, so accept any group variant to survive such renames.
	 *
	 * Checks the class attribute string directly instead of iterating classList
	 *  to avoid allocating an array for every rendered message.
	 */
	isChatMessageGroupEl(node: Element | null | undefined): node is HTMLElement {
		if (!node) return false
		const className = node.getAttribute('class')
		if (className === null) return false
		// Named groups are serialized as `group/<name>`, group-hover/... classes don't contain `group/`
		return className.indexOf('group/') !== -1 || node.classList.contains('group')
	}

	renderChatMessage(messageNode: HTMLElement) {
		const { settingsManager } = this.rootContext
		const { emotesManager, usersManager } = this.session
		const { channelData } = this.session
		const channelId = channelData.channelId

		/*
		* Old Kick chat message structure:
			<div>
				<div data-chat-entry="...">
						<div class="chat-entry">
							<div></div> <--|| Wrapper for reply message attachment ||
							<div> <--|| Chat message wrapper node ||
								<span class="chat-message-identity">Foobar</span>
								<span class="font-bold text-white">: </span>
								<span class="chat-entry-content-deleted"></span> <--|| Element created when message is deleted, elements below are removed ||
								<span> <--|| The content nodes start here ||
										<span class="chat-entry-content"> <--|| Chat message components (text component) ||
											Foobar
										</span>
								</span>
								<span>
										<div class="chat-emote-container"> <--|| Chat message components (emote component) ||
											<div class="relative">
												<img>
											</div>
										</div>
								</span>
							</div>
						</div>
				</div>
			</div>

		* Previous Kick chat message structure:
			<div class="absolute inset-x-0 top-0" data-index="0">
				<div class="group relative">
						<div class="betterhover:group-hover:bg-shade-lower ..."> <--|| Chat message body wrapper ||
							<div class="inline-flex" style="display: var(--chatroom-mod-actions-display);">
								<button></button> <--|| Delete message ||
								<button></button> <--|| Timeout user ||
								<button></button> <--|| Ban user ||
							</div>
							<span>02:20 PM</span> <--|| Timestamp ||
							<div class="flex-nowrap"> <--|| Identity container ||
								<div></div> <--|| Badges container ||
								<button title="The Username">The Username</button>
							</div>
							<span>: </span> <--|| Identity separator ||
							<span> <--|| Chat message content wrapper ||
								<span data-emote-id="39284" data-emote-name="vibePlz">...</span>
								KEKW
							</span>
						</div>
						<div id="chat-message-actions" class="...">
							<button aria-label="Pin"></button>
							<button aria-label="Delete"></button>
						</div>
				</div>
			</div>

		* Current Kick chat message structure:
			<div id="chatroom-messages" class="relative h-full w-full overflow-y-auto contain-strict"> <--|| Scroll container ||
				<div class="no-scrollbar relative"> <--|| Virtualized messages container ||
						<div class="absolute inset-x-0 top-0" data-index="0" style="transform: translateY(...);"> <--|| Virtualized chat message row ||
							<div class="group/message relative px-2 lg:px-3"> <--|| Tailwind group wrapper, was `group` before, can be a named group ||
								<div class="w-full min-w-0 shrink-0 rounded-lg px-2 break-words ..."> <--|| Chat message body wrapper ||
										<div class="inline-flex max-w-full flex-nowrap items-baseline"> <--|| NEW: Header wrapper containing mod actions, timestamp, identity and separator ||
											<div class="inline-flex" style="display: var(--chatroom-mod-actions-display);">
												<button></button> <--|| Delete message ||
												<button></button> <--|| Timeout user ||
												<button></button> <--|| Ban user ||
											</div>
											<span class="text-neutral pr-1 font-semibold whitespace-nowrap">02:20 PM</span> <--|| Timestamp ||
											<div class="inline-flex min-w-0 flex-nowrap items-baseline rounded cursor-pointer ..."> <--|| Identity container ||
												<div class="flex items-center gap-1 self-center pr-1">
														<div data-testid="identity-badge-broadcaster">...</div> <--|| Badges container ||
												</div>
												<button title="The Username" data-prevent-expand="true">The Username</button> <--|| Username ||
											</div>
											<span class="inline-flex font-bold" aria-hidden="true">: </span> <--|| Identity separator ||
										</div>
										<span class="leading-[1.55] font-normal"> <--|| Chat message content wrapper, now OUTSIDE the header wrapper ||
											<span data-emote-id="39284" data-emote-name="vibePlz">...</span>
											KEKW
										</span>
								</div>
								<div class="first-of absolute right-0 bottom-0 z-absolute ..."> <--|| Hover message actions ||
										<button aria-label="Pin"></button>
										<button aria-label="Delete"></button>
								</div>
							</div>
						</div>
				</div>
			</div>

		* Important structural change:
		* The timestamp, identity and separator are no longer direct siblings of the message content.
		* They are nested inside a new inline-flex header wrapper, while the message content remains
		* a direct child of the chat message body wrapper.

		* We unpack the chat message components and render them in our format:
			<div class="ntv__chat-message">
				<div class="group relative">
						<--|| Original Kick content remains the same ||-->
				</div>
				<div class="ntv__chat-message__inner">
						<div class="ntv__chat-message">
							<span class="ntv__chat-message__identity">...</span>
							<span class="ntv__chat-message__part">Foobar</span>
							<span class="ntv__chat-message__part ntv__inline-emote-box">
								<img>
							</span>
						</div>
				</div>
			</div>
		*/

		// Message is chatroom history breaker "----- New messages -----"
		if (!messageNode.children || !this.isChatMessageGroupEl(messageNode.firstElementChild)) {
			messageNode.classList.add('ntv__chat-message')
			messageNode.classList.remove('ntv__chat-message--unrendered')

			if (messageNode.firstElementChild?.classList.contains('items-center')) {
				messageNode.classList.add('ntv__chat-message--history-breaker')
			} else {
				messageNode.classList.add('ntv__chat-message--history-breaker')
			}

			return
		}

		const messageObject: ChatMessage = {
			username: '',
			createdAt: '',
			isReply: false,
			isReplyToMe: false,
			badges: [],
			content: [],
			style: {
				color: ''
			}
		}

		const ntvMessageInnerEl = document.createElement('div')

		const ntvIdentityWrapperEl = document.createElement('div')
		ntvIdentityWrapperEl.classList.add('ntv__chat-message__identity')

		let groupElementNode: Element | null | undefined = messageNode.firstElementChild
		if (!this.isChatMessageGroupEl(groupElementNode))
			groupElementNode = groupElementNode?.nextElementSibling

		if (!this.isChatMessageGroupEl(groupElementNode)) {
			messageNode.classList.remove('ntv__chat-message--unrendered')
			error('KICK', 'UI', 'Chat message content wrapper node not found', messageNode)
			return
		}

		// ;(groupElementNode as HTMLElement).style.display = 'none'

		let betterHoverEl = groupElementNode.firstElementChild
		if (!betterHoverEl) {
			messageNode.classList.remove('ntv__chat-message--unrendered')
			error('KICK', 'UI', 'Better hover element not found')
			return
		}
		if (betterHoverEl.tagName === 'BUTTON' || betterHoverEl.getAttribute('type') === 'button') {
			betterHoverEl = betterHoverEl.firstElementChild
		}
		if (!betterHoverEl) {
			messageNode.classList.remove('ntv__chat-message--unrendered')
			error('KICK', 'UI', 'Better hover element not found')
			return
		}

		const messageHasMentionedMe = betterHoverEl.classList.contains('border-surface-fg-brand')
		if (messageHasMentionedMe) {
			messageNode.classList.add('ntv__chat-message--mentioned-me')
		}

		let isReply = false
		let isReplyToMe = false
		if (betterHoverEl.firstElementChild?.classList.contains('w-full')) {
			isReply = true
			messageObject.isReply = true

			if (betterHoverEl.classList.contains('border-surface-fg-brand')) {
				isReplyToMe = true
				messageObject.isReplyToMe = true
				messageNode.classList.add('ntv__chat-message--reply-to-me')
			}

			// Clone the reply message attachment to our chat message container
			const replyMessageAttachmentEl = betterHoverEl.firstElementChild
			if (!replyMessageAttachmentEl) {
				messageNode.classList.remove('ntv__chat-message--unrendered')
				error('KICK', 'UI', 'Reply message attachment element not found', messageNode)
				return
			}

			const ntvMessageAttachmentEl = replyMessageAttachmentEl.cloneNode(true) as HTMLElement
			ntvMessageAttachmentEl.className = 'ntv__chat-message__attachment'
			ntvMessageAttachmentEl.setAttribute('title', ntvMessageAttachmentEl.textContent || '')
			ntvMessageInnerEl.append(ntvMessageAttachmentEl)
			;(replyMessageAttachmentEl as HTMLElement).style.setProperty('display', 'none', 'important')

			const ntvReplyMessageAttachmentEl = replyMessageAttachmentEl.cloneNode(true) as HTMLElement
			ntvReplyMessageAttachmentEl.classList.add('ntv__chat-message__reply-attachment')
			messageNode.append(ntvReplyMessageAttachmentEl)
		}

		const messageBodyWrapper = isReply ? betterHoverEl.lastElementChild : betterHoverEl
		if (!messageBodyWrapper) {
			messageNode.classList.remove('ntv__chat-message--unrendered')
			error('KICK', 'UI', 'Chat message body wrapper node not found', messageNode)
			return
		}

		const headerWrapperEl = messageBodyWrapper.firstElementChild?.matches('div.inline-flex.items-baseline')
			? messageBodyWrapper.firstElementChild
			: messageBodyWrapper

		let ntvModBtnsWrapperEl: HTMLElement | null = null
		if (channelData.me.isBroadcaster || channelData.me.isModerator || channelData.me.isSuperAdmin) {
			// mod quick buttons can be in different places depending on if message is a reply or not
			const modBtnsWrapperEl = headerWrapperEl.firstElementChild

			if (modBtnsWrapperEl?.classList.contains('inline-flex')) {
				ntvModBtnsWrapperEl = document.createElement('div')
				ntvModBtnsWrapperEl.className = 'ntv__chat-message__mod-buttons'

				const modDeleteBtnEl = modBtnsWrapperEl.children[0]
				const modTimeoutBtnEl = modBtnsWrapperEl.children[1]
				const modBanBtnEl = modBtnsWrapperEl.children[2]
				const ntvModDeleteBtnEl = modDeleteBtnEl.cloneNode(true) as HTMLElement
				const ntvModTimeoutBtnEl = modTimeoutBtnEl.cloneNode(true) as HTMLElement
				const ntvModBanBtnEl = modBanBtnEl.cloneNode(true) as HTMLElement

				ntvModBtnsWrapperEl.append(ntvModDeleteBtnEl, ntvModTimeoutBtnEl, ntvModBanBtnEl)

				ntvModDeleteBtnEl.addEventListener('click', () => {
					const mEvent = new MouseEvent('click', { bubbles: true, cancelable: true })
					Object.defineProperty(mEvent, 'target', { value: modDeleteBtnEl, enumerable: true })
					modDeleteBtnEl.dispatchEvent(mEvent)
				})
				ntvModTimeoutBtnEl.addEventListener('click', () => {
					const mEvent = new MouseEvent('click', { bubbles: true, cancelable: true })
					Object.defineProperty(mEvent, 'target', { value: modTimeoutBtnEl, enumerable: true })
					modTimeoutBtnEl.dispatchEvent(mEvent)
				})
				ntvModBanBtnEl.addEventListener('click', () => {
					const mEvent = new MouseEvent('click', { bubbles: true, cancelable: true })
					Object.defineProperty(mEvent, 'target', { value: modBanBtnEl, enumerable: true })
					modBanBtnEl.dispatchEvent(mEvent)
				})
			}
		}

		// First element child might be the reply message attachment wrapper, so we get last instead
		const contentWrapperNode = messageBodyWrapper.querySelector(
			':scope > span:last-of-type'
		) as HTMLElement | null
		if (!contentWrapperNode) {
			messageNode.classList.remove('ntv__chat-message--unrendered')
			error('KICK', 'UI', 'Chat message content wrapper node not found', messageNode)
			return
		}

		let timestampEl = headerWrapperEl.firstElementChild
		while (timestampEl && timestampEl.tagName !== 'SPAN') timestampEl = timestampEl.nextElementSibling
		if (!timestampEl) {
			messageNode.classList.remove('ntv__chat-message--unrendered')
			error('KICK', 'UI', 'Chat message timestamp node not found', messageNode)
			return
		}
		messageObject.createdAt = timestampEl.textContent || '00:00 AM'

		const ntvTimestampEl = document.createElement('span')
		ntvTimestampEl.className = 'ntv__chat-message__timestamp'
		ntvTimestampEl.textContent = messageObject.createdAt

		const identityEl = timestampEl?.nextElementSibling
		if (!identityEl) {
			messageNode.classList.remove('ntv__chat-message--unrendered')
			error('KICK', 'UI', 'Chat message identity node not found', messageNode)
			return
		}

		const ntvBadgesEl = document.createElement('span')
		ntvBadgesEl.className = 'ntv__chat-message__badges'

		const badgesEl = identityEl.firstElementChild // Only exists if user has badges
		if (badgesEl && badgesEl.tagName === 'DIV') {
			if (badgesEl.firstElementChild)
				ntvBadgesEl.append(
					...Array.from(badgesEl.children).map(badgeWrapperEl => {
						const subWrapperEl = badgeWrapperEl.firstElementChild
						const svgEl = subWrapperEl?.firstElementChild
						svgEl?.setAttribute('class', 'ntv__badge')
						subWrapperEl?.setAttribute('class', 'ntv__chat-message__badge')
						// messageObject.badges.push(subWrapperEl?.title || '')
						return subWrapperEl || badgeWrapperEl
					})
				)
		}

		let usernameEl = identityEl.firstElementChild as HTMLElement
		while (usernameEl && usernameEl.tagName !== 'BUTTON')
			usernameEl = usernameEl.nextElementSibling as HTMLElement
		if (!usernameEl) {
			messageNode.classList.remove('ntv__chat-message--unrendered')
			error('KICK', 'UI', 'Chat message username node not found', messageNode)
		}

		const username = usernameEl.textContent?.trim() || ''
		messageObject.username = username
		messageObject.style.color = usernameEl.style.color

		const ntvUsernameEl = document.createElement('span')
		ntvUsernameEl.className = 'ntv__chat-message__username'
		ntvUsernameEl.title = username
		ntvUsernameEl.setAttribute('ntv-username', username)
		ntvUsernameEl.textContent = usernameEl.textContent || 'Unknown user'
		ntvUsernameEl.style.color = usernameEl.style.color

		if (!channelData.isVod && username) {
			if (usersManager.hasMutedUser(username)) {
				messageNode.classList.add('ntv__chat-message--muted')
				return
			}

			if (!usersManager.hasSeenUser(username)) {
				const enableFirstMessageHighlight = settingsManager.getSetting(
					channelId,
					'chat.messages.highlight_first_time'
				)
				const highlightWhenModeratorOnly = settingsManager.getSetting(
					channelId,
					'chat.messages.highlight_first_moderator'
				)
				if (
					enableFirstMessageHighlight &&
					(!highlightWhenModeratorOnly || (highlightWhenModeratorOnly && channelData.me.isModerator))
				) {
					messageNode.classList.add('ntv__chat-message--first-message')
				}

				// TODO It's not great, but we dont have slug or user ID here anymore
				usersManager.registerUser(username, username)
			}
		}

		const separatorEl = identityEl?.nextElementSibling
		if (!separatorEl || !separatorEl.hasAttribute('aria-hidden')) {
			messageNode.classList.remove('ntv__chat-message--unrendered')
			error('KICK', 'UI', 'Chat message separator node not found', separatorEl)
			return
		}
		const ntvSeparatorEl = document.createElement('span')
		ntvSeparatorEl.className = 'ntv__chat-message__separator'
		ntvSeparatorEl.textContent = ':'

		// Add NTV badge to badges container
		if (settingsManager.getSetting(channelId, 'chat.badges.show_ntv_badge')) {
			// Check if message has been signed by NTV
			const lastChildNode = contentWrapperNode.lastChild
			if (lastChildNode?.textContent?.endsWith(U_TAG_NTV_AFFIX)) {
				const badgeEl = parseHTML(
					this.session.badgeProvider.getBadge({ type: 'nipahtv' } as Badge) as string,
					true
				) as HTMLElement

				ntvBadgesEl.append(badgeEl)
			}
		}

		if (ntvModBtnsWrapperEl) ntvIdentityWrapperEl.append(ntvModBtnsWrapperEl)
		ntvIdentityWrapperEl.append(ntvTimestampEl, ntvBadgesEl, ntvUsernameEl, ntvSeparatorEl)

		const messageParts: ChatMessagePart[] = []
		for (const contentNode of contentWrapperNode.childNodes) {
			if (contentNode.nodeType === Node.TEXT_NODE) {
				emotesManager.parseEmoteText(contentNode.textContent || '', messageParts)
			} else if (contentNode instanceof HTMLElement && contentNode!.tagName === 'SPAN') {
				// Unwrap and clean up native Kick emotes
				const imgEl = contentNode.firstElementChild?.firstElementChild
				if (!imgEl || imgEl instanceof HTMLImageElement === false) {
					error('KICK', 'UI', 'Emote image element not found', imgEl)
					continue
				}

				const emoteId = contentNode.getAttribute('data-emote-id')
				const emoteName = contentNode.getAttribute('data-emote-name')
				if (!emoteId || !emoteName) {
					error('KICK', 'UI', 'Emote ID or name not found', contentNode)
					continue
				}

				// Will not return anything for subscriber emotes that are not loaded
				let emote = emotesManager.getEmoteByName(emoteName)

				if (!emote) {
					emote = {
						id: emoteId,
						name: emoteName,
						isSubscribersOnly: true,
						provider: PROVIDER_ENUM.KICK
					} as Emote
				}

				messageParts.push({
					type: 'emote' as const,
					emote
				})
			} else {
				messageParts.push(contentNode.cloneNode(true))
			}
		}

		const hasEmotesInMessage = messageParts.some(
			part => typeof part === 'object' && part !== null && 'type' in part && part.type === 'emote'
		)

		if (hasEmotesInMessage) {
			messageNode.classList.add('ntv__chat-message--has-emotes')
		}

		const clipAttachmentEl = contentWrapperNode.nextElementSibling
		if (clipAttachmentEl && clipAttachmentEl.nodeName === 'BUTTON') {
			const clipPreviewBtnEl = clipAttachmentEl.cloneNode(true)
			// Forward the click event to the original clickable clip attachment preview element
			clipPreviewBtnEl.addEventListener('click', evt => {
				evt.preventDefault()
				evt.stopPropagation()
				evt.stopImmediatePropagation()

				const event = new MouseEvent('click', { bubbles: true, cancelable: true })
				Object.defineProperty(event, 'target', { value: clipAttachmentEl, enumerable: true })
				clipAttachmentEl.dispatchEvent(event)
			})
			messageParts.push(clipPreviewBtnEl)
		}

		messageObject.content = messageParts

		;(groupElementNode as HTMLElement).style.display = 'none'

		// const ntvMessagePartsWrapperEl = document.createElement('div')
		// ntvMessagePartsWrapperEl.className = 'ntv__chat-message__parts-wrapper'
		// ntvMessagePartsWrapperEl.append(...messagePartNodes)

		this.rootContext.renderMessagePipeline.process(messageObject, ntvBadgesEl, ntvUsernameEl, messageParts)

		ntvMessageInnerEl.className = 'ntv__chat-message__inner'
		ntvMessageInnerEl.append(ntvIdentityWrapperEl)
		ntvMessageInnerEl.append(...this.renderMessageParts(messageParts))

		// Append all the nodes to our own chat message container
		// We do this late so checks can be done and bailout early
		//   if necessary leaving the original message untouched
		// messageNode.append(ntvChatMessageEl)
		messageNode.append(ntvMessageInnerEl)
		// messageNode.append(ntvIdentityWrapperEl)
		// messageNode.append(...messagePartNodes)
		// messageNode.append(ntvMessagePartsWrapperEl)

		messageNode.classList.add('ntv__chat-message')
		// messageNode.style.removeProperty('display')
		messageNode.classList.remove('ntv__chat-message--unrendered')

		// Pull out the chat message actions wrapper with action buttons
		const chatMessageActionsEl = groupElementNode.querySelector('.z-absolute.rounded')

		if (chatMessageActionsEl) {
			// chatMessageActionsEl.removeAttribute('id')
			// chatMessageActionsEl.classList.add('kick__chat-message__actions')

			const ntvChatMessageActionsEl = document.createElement('div')
			ntvChatMessageActionsEl.className = chatMessageActionsEl.className
			ntvChatMessageActionsEl.classList.add('kick__chat-message__actions')
			ntvChatMessageActionsEl.classList.remove('hidden')

			// Backwards compatibility
			const replyButtonEl = chatMessageActionsEl.querySelector('[aria-label="Reply"]')
			replyButtonEl?.classList.add('kick__reply-button')

			// We clone the buttons and attach new event listeners to forward the click events to the original buttons
			for (const buttonEl of chatMessageActionsEl.children) {
				const ntvBtnEl = buttonEl.cloneNode(true)
				ntvBtnEl.addEventListener('click', evt => {
					evt.preventDefault()
					evt.stopPropagation()
					evt.stopImmediatePropagation()

					let ariaLabel
					switch (document.documentElement.lang) {
						case 'ar': // Arabic
							ariaLabel = 'ردّ'
							break
						case 'be': // Belarusian
							ariaLabel = 'Адказаць'
							break
						case 'bg': // Bulgarian
							ariaLabel = 'Отговаряне'
							break
						case 'cs': // Czech
							ariaLabel = 'Odpovědět'
							break
						case 'da': // Danish
							ariaLabel = 'Svar'
							break
						case 'de': // German
							ariaLabel = 'Antworten'
							break
						case 'el': // Greece
							ariaLabel = 'Απάντηση'
							break
						case 'es': // Spain
							ariaLabel = 'Responder'
							break
						case 'fi': // Suomi
							ariaLabel = 'Vastaa'
							break
						case 'fr': // French
							ariaLabel = 'Répondre'
							break
						case 'hi': // Hindi
							ariaLabel = 'जवाब देना'
							break
						case 'hr': // Croatian
							ariaLabel = 'Odgovori'
							break
						case 'hu': // Hungarian
							ariaLabel = 'Válasz'
							break
						case 'id': // Indonesian
							ariaLabel = 'Jawab'
							break
						case 'it': // Italian
							ariaLabel = 'Rispondi'
							break
						case 'ja': // Japanese
							ariaLabel = '返信'
							break
						case 'ko': // Korean
							ariaLabel = '답장'
							break
						case 'lt': // Lithuanian
							ariaLabel = 'Atsakyti'
							break
						case 'lv': // Latvian
							ariaLabel = 'Atbildēt'
							break
						case 'mk': // Macedonian
							ariaLabel = 'Одговори'
							break
						case 'mn': // Mongolian
							ariaLabel = 'Хариулах'
							break
						case 'ms': // Malaysian
							ariaLabel = 'Balas'
							break
						case 'nl': // Nederlands
							ariaLabel = 'Reageer'
							break
						case 'no': // Norsk
							ariaLabel = 'Svar'
							break
						case 'pl': // Polish
							ariaLabel = 'Odpowiedz'
							break
						case 'pt': // Portuguese
							ariaLabel = 'Responder'
							break
						case 'ro': // Romanian
							ariaLabel = 'Răspunde'
							break
						case 'ru': // Russian
							ariaLabel = 'Ответить'
							break
						case 'sk': // Slovak
							ariaLabel = 'Odpovedať'
							break
						case 'sr': // Serbian
							ariaLabel = 'Odgovori'
							break
						case 'sv': // Swedish
							ariaLabel = 'Svara'
							break
						case 'tr': // Turkish
							ariaLabel = 'Yanıtla'
							break
						case 'th': // Thai
							ariaLabel = 'ตอบ'
							break
						case 'vi': // Vietnamese
							ariaLabel = 'Hồi đáp'
							break
						case 'zh': // Chinese
							ariaLabel = '回复'
							break
						case 'zh-Hant': // Chinese (Traditional)
							ariaLabel = '回覆'
							break

						// Predictive entries
						case 'af': // Afrikaans
							ariaLabel = 'Antwoord'
							break
						case 'az': // Azerbaijani
							ariaLabel = 'Cavab ver'
							break
						case 'bn': // Bengali
							ariaLabel = 'উত্তর দিন'
							break
						case 'bs': // Bosnian
							ariaLabel = 'Odgovori'
							break
						case 'ca': // Catalan
							ariaLabel = 'Respon'
							break
						case 'cy': // Welsh
							ariaLabel = 'Ymateb'
							break
						case 'et': // Estonian
							ariaLabel = 'Vasta'
							break
						case 'eu': // Basque
							ariaLabel = 'Erantzun'
							break
						case 'fa': // Persian
							ariaLabel = 'پاسخ'
							break
						case 'fil': // Filipino
							ariaLabel = 'Tumugon'
							break
						case 'ga': // Irish
							ariaLabel = 'Freagair'
							break
						case 'gl': // Galician
							ariaLabel = 'Responder'
							break
						case 'gu': // Gujarati
							ariaLabel = 'જવાબ આપો'
							break
						case 'he': // Hebrew
							ariaLabel = 'השב'
							break
						case 'hy': // Armenian
							ariaLabel = 'Պատասխանել'
							break
						case 'is': // Icelandic
							ariaLabel = 'Svara'
							break
						case 'ka': // Georgian
							ariaLabel = 'პასუხი'
							break
						case 'kk': // Kazakh
							ariaLabel = 'Жауап беру'
							break
						case 'km': // Khmer
							ariaLabel = 'ឆ្លើយតប'
							break
						case 'kn': // Kannada
							ariaLabel = 'ಉತ್ತರಿಸಿ'
							break
						case 'lo': // Lao
							ariaLabel = 'ຕອບ'
							break
						case 'ml': // Malayalam
							ariaLabel = 'മറുപടി നൽകുക'
							break
						case 'mr': // Marathi
							ariaLabel = 'उत्तर द्या'
							break
						case 'mt': // Maltese
							ariaLabel = 'Wieġeb'
							break
						case 'my': // Burmese
							ariaLabel = 'ပြန်ကြားရန်'
							break
						case 'nb': // Norwegian Bokmål
							ariaLabel = 'Svar'
							break
						case 'ne': // Nepali
							ariaLabel = 'जवाफ दिनुहोस्'
							break
						case 'nn': // Norwegian Nynorsk
							ariaLabel = 'Svar'
							break
						case 'pa': // Punjabi
							ariaLabel = 'ਜਵਾਬ ਦਿਓ'
							break
						case 'sl': // Slovenian
							ariaLabel = 'Odgovori'
							break
						case 'sq': // Albanian
							ariaLabel = 'Përgjigju'
							break
						case 'sw': // Swahili
							ariaLabel = 'Jibu'
							break
						case 'ta': // Tamil
							ariaLabel = 'பதிலளி'
							break
						case 'te': // Telugu
							ariaLabel = 'ప్రత్యుత్తరం ఇవ్వండి'
							break
						case 'uk': // Ukrainian
							ariaLabel = 'Відповісти'
							break
						case 'ur': // Urdu
							ariaLabel = 'جواب دیں'
							break
						case 'uz': // Uzbek
							ariaLabel = 'Javob berish'
							break
						case 'zh-Hans': // Chinese (Simplified)
							ariaLabel = '回复'
							break

						default:
							ariaLabel = 'Reply'
					}

					// Is the click the reply action button?
					if (
						evt.currentTarget instanceof HTMLElement &&
						evt.currentTarget.getAttribute('aria-label') === ariaLabel
					) {
						this.handleMessageReplyBtnClick(messageNode, buttonEl as HTMLElement)
					}
					// Forward the event to the original button for other actions (like pinning message, etc)
					else {
						const event = new MouseEvent('click', { bubbles: true, cancelable: true })
						Object.defineProperty(event, 'target', { writable: false, value: buttonEl })
						buttonEl.dispatchEvent(event)
					}
				})
				ntvChatMessageActionsEl.append(ntvBtnEl)
			}

			messageNode.append(ntvChatMessageActionsEl)
		}

		// Forward event to Kick's original username element
		ntvUsernameEl.addEventListener('click', evt => {
			const event = new MouseEvent('click', { bubbles: true, cancelable: false })
			Object.defineProperty(event, 'target', { value: usernameEl, enumerable: true })
			usernameEl.dispatchEvent(event)
		})

		// Observe class changes to detect when message is deleted
		this.deletedChatEntryObserver?.observe(contentWrapperNode, {
			childList: true,
			attributes: false,
			subtree: false
		})

		// Adding this class removes the display: none from the chat message, causing a reflow
		// messageNode.classList.add('ntv__chat-message__wrapper')

		// this.session.eventBus.publish('ntv.chat.message.new', messageObject)
	}

	async loadNativeKickFallbackReplyBehaviour(fallbackButtonEl: HTMLElement) {
		// const channelData = this.session.channelData

		const event = new MouseEvent('click', { bubbles: true, cancelable: true })
		Object.defineProperty(event, 'target', { writable: false, value: fallbackButtonEl })
		fallbackButtonEl.dispatchEvent(event)

		// Because there's no message IDs in DOM it's impossible to handle reply message behaviour properly
		//  so we have to do this ugly temporary solution where we restore the original Kick text field.
		// This is only temporary until we have fully implemented our own chat message system.
		const textFieldEl = this.elm.textField!
		const kickTextFieldEl = document.querySelector('.editor-input[contenteditable="true"]') as HTMLElement

		textFieldEl.parentElement!.style.display = 'none'
		kickTextFieldEl?.parentElement?.style.setProperty('display', 'block', 'important')

		const kickEmoteButtonEl = kickTextFieldEl?.parentElement?.nextElementSibling as HTMLElement
		if (kickEmoteButtonEl) kickEmoteButtonEl.style.setProperty('display', 'flex', 'important')

		this.elm.submitButton!.style.setProperty('display', 'none', 'important')
		this.elm.originalSubmitButton!.style.setProperty('display', 'flex', 'important')
		;(document.querySelector('.ntv__emote-menu-button') as HTMLElement)?.style.setProperty(
			'display',
			'none',
			'important'
		)
		;(document.querySelector('.ntv__quick-emotes-holder') as HTMLElement)?.style.setProperty(
			'display',
			'none',
			'important'
		)

		await waitForElements(['.kick__chat-footer path[d*="M28 6.99204L25.008 4L16"]'], 2000)

		const closeReplyButton = document
			.querySelector('.kick__chat-footer path[d*="M28 6.99204L25.008 4L16"]')
			?.closest('button')!

		const replyPreviewWrapperEl = closeReplyButton.closest('.flex.flex-col')?.parentElement
		if (!replyPreviewWrapperEl) return error('KICK', 'UI', 'Reply preview wrapper element not found')

		const restoreFields = () => {
			kickTextFieldEl!.parentElement!.style.removeProperty('display')
			textFieldEl.parentElement!.style.removeProperty('display')
			this.elm.submitButton!.style.removeProperty('display')
			this.elm.originalSubmitButton!.style.removeProperty('display')
			;(document.querySelector('.ntv__quick-emotes-holder') as HTMLElement)?.style.removeProperty(
				'display'
			)
			;(document.querySelector('.ntv__emote-menu-button') as HTMLElement)?.style.removeProperty('display')

			const kickEmoteButtonEl = kickTextFieldEl?.parentElement?.nextElementSibling as HTMLElement
			if (kickEmoteButtonEl) kickEmoteButtonEl.style.removeProperty('display')
		}

		if (!isElementInDOM(replyPreviewWrapperEl)) restoreFields()
		else {
			// Attach observer to reply message button to detect when the element is removed
			//  so we know the reply message has been closed and we can restore the text field.
			const observer = new MutationObserver(mutations => {
				mutations.forEach(mutation => {
					if (mutation.removedNodes.length) {
						restoreFields()
						observer.disconnect()
					}
				})
			})
			observer.observe(replyPreviewWrapperEl, { childList: true })
		}

		// Theres some weird bug where the observer doesnt trigger when the reply message is closed
		//  so we have to add a setInterval to check if the reply message is still in the DOM.
		const footerEl = document.querySelector('.kick__chat-footer')
		if (!footerEl) return error('KICK', 'UI', 'Footer element not found')

		const textFieldParent = textFieldEl.parentElement!
		const intervalId = setInterval(() => {
			const closeReplyBtnEl = footerEl.querySelector('path[d*="M28 6.99204L25.008 4L16"]')
			if (!closeReplyBtnEl) {
				if (textFieldParent.style.display === 'none') restoreFields()
				clearInterval(intervalId)
			}
		}, 400)

		kickTextFieldEl?.focus()
	}

	async handleMessageReplyBtnClick(messageNode: HTMLElement, fallbackButtonEl: HTMLElement) {
		const { inputController } = this
		const { channelData } = this.session
		if (!channelData.me.isLoggedIn) return

		const randomId = 'NTV' + Math.random().toString(36).substring(2, 11)
		messageNode.classList.add(randomId)

		const messageProps = await ReactivePropsFromMain.getByClassName(randomId)
		if (!messageProps) return this.loadNativeKickFallbackReplyBehaviour(fallbackButtonEl)

		const chatEntry = messageProps.chatEntry
		if (!chatEntry) return this.loadNativeKickFallbackReplyBehaviour(fallbackButtonEl)

		const { chat_id, content: messageContent, created_at, id: messageId, user_id, sender } = chatEntry.data
		if (!sender) return this.loadNativeKickFallbackReplyBehaviour(fallbackButtonEl)

		const { id: senderId, slug: senderSlug, username: senderUsername } = sender
		if (!senderId || !senderUsername) return this.loadNativeKickFallbackReplyBehaviour(fallbackButtonEl)

		if (!inputController) return error('KICK', 'UI', 'Input controller not loaded for reply behaviour')

		// Handle the reply message UI
		const replyMessageWrapperEl = document.createElement('div')
		replyMessageWrapperEl.classList.add('ntv__reply-message__wrapper')
		document.querySelector('#chat-input-wrapper')?.parentElement?.prepend(replyMessageWrapperEl)
		this.elm.replyMessageWrapper = replyMessageWrapperEl

		const msgInnerEl = messageNode.querySelector('.ntv__chat-message__inner')
		if (!msgInnerEl) {
			error('KICK', 'UI', 'Message inner element not found', messageNode)
			return this.loadNativeKickFallbackReplyBehaviour(fallbackButtonEl)
		}

		// Uses username, not slug!
		this.replyMessage(Array.from(msgInnerEl.children), messageId, messageContent, senderId, senderUsername)

		inputController.addEventListener('keydown', 9, (event: KeyboardEvent) => {
			if (event.key === 'Escape' && (this.replyMessageData || this.replyMessageComponent)) {
				this.destroyReplyMessageContext()
			}
		})

		document.addEventListener('keydown', (event: KeyboardEvent) => {
			if (event.key === 'Escape' && (this.replyMessageData || this.replyMessageComponent)) {
				this.destroyReplyMessageContext()
			}
		})
	}

	applyModViewFixes() {
		const chatroomEl = document.getElementById('chatroom')
		if (chatroomEl) {
			const chatroomParentEl = chatroomEl.parentElement! as HTMLElement
			chatroomParentEl.style.setProperty('overflow-x', 'hidden')
		}
	}

	renderPinnedMessageContent(contentBodyEl: HTMLElement) {
		log('KICK', 'UI', 'Rendering pinned message..')

		const ntvPinnedMessageBodyEl = document.createElement('div')
		ntvPinnedMessageBodyEl.className = 'ntv__pinned-message__content'
		const emotesManager = this.session.emotesManager

		const parsedEmoteParts: Array<
			string | Node | { type: 'emote'; emote: Emote } | { type: 'emoji'; url: string; alt: string }
		> = []
		for (const childNode of Array.from(contentBodyEl.childNodes)) {
			if (childNode.nodeType === Node.TEXT_NODE) {
				emotesManager.parseEmoteText(childNode.textContent || '', parsedEmoteParts)
			} else if (childNode.nodeType === Node.ELEMENT_NODE) {
				const emoteName = (childNode as HTMLElement).getAttribute('data-emote-name')
				const emoteId = (childNode as HTMLElement).getAttribute('data-emote-id')

				if (!emoteId || !emoteName) {
					error('KICK', 'UI', 'Emote ID or name not found', childNode)
					parsedEmoteParts.push(childNode.cloneNode(true))
					continue
				}

				let emote = emotesManager.getEmoteByName(emoteName)
				if (!emote) {
					emote = {
						id: emoteId,
						name: emoteName,
						isSubscribersOnly: true,
						provider: PROVIDER_ENUM.KICK
					} as Emote
				}

				parsedEmoteParts.push({
					type: 'emote',
					emote
				})
			} else {
				error('KICK', 'UI', 'Unknown node found for pinned message', childNode)
				parsedEmoteParts.push(childNode.cloneNode(true))
			}
		}

		ntvPinnedMessageBodyEl.append(...this.renderMessageParts(parsedEmoteParts))
		contentBodyEl.before(ntvPinnedMessageBodyEl)
	}

	insertNodesInChat(embedNodes: Node[]) {
		if (!embedNodes.length) return error('KICK', 'UI', 'No nodes to insert in chat')

		const textFieldEl = this.elm.textField
		if (!textFieldEl) return error('KICK', 'UI', 'Text field not loaded for inserting node')

		const selection = window.getSelection()
		if (selection && selection.rangeCount) {
			const range = selection.getRangeAt(0)
			const caretIsInTextField =
				range.commonAncestorContainer === textFieldEl ||
				range.commonAncestorContainer?.parentElement === textFieldEl

			if (caretIsInTextField) {
				range.deleteContents()
				for (const node of embedNodes) {
					range.insertNode(node)
				}
				selection.collapseToEnd()
			} else {
				textFieldEl.append(...embedNodes)
			}
		} else {
			textFieldEl.append(...embedNodes)
		}

		textFieldEl.normalize()
		textFieldEl.dispatchEvent(new Event('input'))
		textFieldEl.focus()
	}

	insertNodeInChat(embedNode: Node) {
		if (embedNode.nodeType !== Node.TEXT_NODE && embedNode.nodeType !== Node.ELEMENT_NODE) {
			return error('KICK', 'UI', 'Invalid node type', embedNode)
		}

		const textFieldEl = this.elm.textField
		if (!textFieldEl) return error('KICK', 'UI', 'Text field not loaded for inserting node')

		const selection = window.getSelection()
		const range = selection?.anchorNode ? selection.getRangeAt(0) : null

		if (range) {
			const caretIsInTextField =
				range.commonAncestorContainer === textFieldEl ||
				range.commonAncestorContainer?.parentElement === textFieldEl

			if (caretIsInTextField) {
				Caret.insertNodeAtCaret(range, embedNode)
			}

			// Caret is not in text field, just append node to end of text field
			else {
				textFieldEl.appendChild(embedNode)
			}

			Caret.collapseToEndOfNode(embedNode)
		}

		// If no range, just append node to end of text field
		else {
			textFieldEl.appendChild(embedNode)
		}

		// Normalize text nodes to merge adjecent text nodes
		textFieldEl.normalize()
		textFieldEl.dispatchEvent(new Event('input'))
		textFieldEl.focus()
	}

	destroy() {
		this.baseAbortController.abort()
		if (this.abortController) this.abortController.abort()
		if (this.chatObserver) this.chatObserver.disconnect()
		if (this.footerObserver) this.footerObserver.disconnect()
		if (this.deletedChatEntryObserver) this.deletedChatEntryObserver.disconnect()
		if (this.replyObserver) this.replyObserver.disconnect()
		if (this.pinnedMessageObserver) this.pinnedMessageObserver.disconnect()
		if (this.vodChatroomObserver) this.vodChatroomObserver.disconnect()
		if (this.inputController) this.inputController.destroy()
		if (this.inputComponentObserver) this.inputComponentObserver.disconnect()
		if (this.submitButtonObserver) this.submitButtonObserver.disconnect()
		if (this.emoteMenu) this.emoteMenu.destroy()
		if (this.emoteMenuButton) this.emoteMenuButton.destroy()
		if (this.emoteMenuButtonObserver) this.emoteMenuButtonObserver.disconnect()
		if (this.quickEmotesHolder) this.quickEmotesHolder.destroy()
		if (this.quickEmotesHolderObserver) this.quickEmotesHolderObserver.disconnect()
		if (this.celebrationsContainerEl) this.celebrationsContainerEl.remove()
		if (this.clearQueuedChatMessagesInterval) clearInterval(this.clearQueuedChatMessagesInterval)
		if (this.reloadUIhackInterval) clearInterval(this.reloadUIhackInterval)
		if (this.emoteMenuButtonPanicResetTimeout) clearTimeout(this.emoteMenuButtonPanicResetTimeout)
		if (this.quickEmotesHolderPanicResetTimeout) clearTimeout(this.quickEmotesHolderPanicResetTimeout)
		if (this.inputComponentPanicResetTimeout) clearTimeout(this.inputComponentPanicResetTimeout)
		if (this.submitButtonPanicResetTimeout) clearTimeout(this.submitButtonPanicResetTimeout)

		if (this.currentEmoteTooltip) {
			this.currentEmoteTooltip.remove()
			this.currentEmoteTooltip = null
		}
		if (this.emoteTooltipPointerMoveHandler) {
			document.removeEventListener('pointermove', this.emoteTooltipPointerMoveHandler)
			this.emoteTooltipPointerMoveHandler = null
		}
		if (this.emoteTooltipTimeout) {
			window.clearTimeout(this.emoteTooltipTimeout)
			this.emoteTooltipTimeout = null
		}

		this.domEventManager.removeAllEventListeners()
		this.unsubscribeAllRootEvents()

		this.restoreOriginalUi()
	}

	restoreOriginalUi() {
		// Remove NTV-injected input/button elements that may remain from incomplete init
		document
			.querySelectorAll('.ntv__message-input__wrapper, .ntv__message-input, .ntv__submit-button')
			.forEach(el => el.remove())

		// Remove inserted elements
		Array.from(document.querySelectorAll('.ntv__chat-message, .ntv__chat-message--unrendered')).forEach(
			node => {
				const el = node as HTMLElement
				el.querySelectorAll('.ntv__chat-message__inner').forEach(innerNode => innerNode.remove())
				el.querySelectorAll('.kick__chat-message__actions').forEach(node => node.remove())
				el.querySelectorAll('#chat-message-actions').forEach(node => {
					node.parentElement?.style.removeProperty('display')
				})

				// Remove all classes starting with ntv__ from the element
				Array.from(el.classList).forEach(className => {
					if (className.startsWith('ntv__')) el.classList.remove(className)
				})
			}
		)

		document
			.querySelectorAll('.ntv__chat-messages-container')
			.forEach(node => node.classList.remove('ntv__chat-messages-container'))
		;['ntv__pinned-message__content'].forEach(className => {
			Array.from(document.querySelectorAll(`.${className}`)).forEach(node => node.remove())
		})

		// Remove classes from everything
		;['ntv__emote-menu-button', 'ntv__submit-button disabled', 'ntv__quick-emotes-holder'].forEach(
			className => {
				Array.from(document.querySelectorAll(`.${className}`)).forEach(node =>
					node.classList.remove(className)
				)
			}
		)
	}
}
